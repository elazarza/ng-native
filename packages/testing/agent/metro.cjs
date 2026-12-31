'use strict';
/**
 * Serves the agent bridge on the app's own Metro:
 *
 * - `POST /ng-native/agent/poll`: each app long-polls here, sending the answer to its last command.
 * - `POST /ng-native/agent/command`: the agent's CLI sends `{ name, args, platform }` and waits for
 *   the answer. With one app connected it goes to that app; with more, `platform` picks one.
 * - `GET /ng-native/agent/metro-logs`: what Metro printed, such as `[angular-native]` warnings and
 *   bundling errors, which the app never sees.
 *
 * Metro listens on the network so a phone can load the bundle, so the two routes that drive the app
 * or read its output answer only a program on this machine. The poll answers any address, for that
 * phone.
 */

const { randomUUID } = require('node:crypto');

const POLL_MS = 20_000;
const COMMAND_MS = 30_000;
const CONNECT_MS = 5_000;
const LINE_LIMIT = 500;
const BODY_LIMIT = 8 << 20;

function withAgentBridge(config, { commandTimeout = COMMAND_MS } = {}) {
  /** Each connected app by the id it polls with: its platform, open poll and commands to send. */
  const apps = new Map();
  /** Each command not yet answered, by its id: the app it went to and how to answer it. */
  const waiting = new Map();
  // An app sends its last answer again once a restarted Metro is back, so a command's id names
  // the Metro that gave it: an answer to another Metro's command matches nothing here.
  const session = randomUUID().slice(0, 8);
  let nextId = 1;

  const hand = (app) => {
    if (!app.poller || !app.queue.length) return;
    const { response, timer } = app.poller;
    app.poller = null;
    clearTimeout(timer);
    send(response, 200, app.queue.shift());
  };

  /** The apps that polled lately; the others have gone, and are forgotten. */
  const connected = () => {
    for (const [id, app] of apps) {
      if (!app.poller && Date.now() - app.lastPoll > POLL_MS + CONNECT_MS) apps.delete(id);
    }
    return [...apps.values()];
  };

  /** Answer the command an app's reply is for: only the app it went to, once it has taken it. */
  const accept = (app, reply) => {
    const asked = reply ? waiting.get(reply.id) : undefined;
    if (!asked || asked.app !== app || app.queue.includes(asked.queued)) return;
    waiting.delete(reply.id);
    asked.answer(reply);
  };

  const poll = (body, response) => {
    const id = String(body?.app ?? 'app');
    const app = apps.get(id) ?? { platform: '', queue: [], poller: null, lastPoll: 0 };
    apps.set(id, app);
    app.platform = String(body?.platform ?? '');
    app.lastPoll = Date.now();
    accept(app, body?.reply);
    // The same app polling again, as after a reload: its old poll will never read an answer.
    if (app.poller) send(app.poller.response, 200, null);
    clearTimeout(app.poller?.timer);
    const timer = setTimeout(() => {
      if (app.poller?.response === response) app.poller = null;
      send(response, 200, null);
    }, POLL_MS);
    app.poller = { response, timer };
    // An app that quit or reloaded mid-poll has gone: a command handed to that poll would be lost.
    response.on?.('close', () => {
      if (app.poller?.response !== response || response.writableEnded) return;
      clearTimeout(timer);
      apps.delete(id);
    });
    hand(app);
  };

  const command = (body, response) => {
    const platform = body?.platform ? String(body.platform) : '';
    const all = connected();
    const matching = platform ? all.filter((app) => app.platform === platform) : all;
    if (!matching.length)
      return send(response, 503, {
        error: all.length
          ? `No ${platform} app is connected to the agent bridge, only ${names(all)}.`
          : 'No app is connected to the agent bridge. Start the app in a development build with agentBridge() set up.',
      });
    if (matching.length > 1)
      return send(response, 409, {
        error: `${matching.length} apps are connected (${names(matching)}): pass --platform to pick one.`,
      });
    const id = `${session}-${nextId++}`;
    const app = matching[0];
    const queued = { id, name: body?.name, args: body?.args };
    const timer = setTimeout(() => {
      waiting.delete(id);
      // Still waiting for the app to poll: taken back, so it cannot run after this answer.
      const at = app.queue.indexOf(queued);
      if (at !== -1) app.queue.splice(at, 1);
      const why = 'It may be in the background, where iOS suspends it, or stopped in a debugger.';
      send(response, 504, {
        error:
          at !== -1
            ? `The app did not take ${body?.name} in time, so it was not run. ${why}`
            : `The app took ${body?.name} and did not answer in time: it may still run. ${why}`,
      });
    }, commandTimeout);
    waiting.set(id, {
      app,
      queued,
      answer: (reply) => {
        clearTimeout(timer);
        send(response, 200, reply);
      },
    });
    app.queue.push(queued);
    hand(app);
  };

  const enhance = config.server?.enhanceMiddleware;
  return {
    ...config,
    server: {
      ...config.server,
      enhanceMiddleware: (middleware, server) => {
        const next = enhance ? enhance(middleware, server) : middleware;
        // Only once a server starts: a release export loads this config too, and serves nothing.
        const lines = captureOutput();
        return (request, response, rest) => {
          const path = (request.url ?? '').split('?')[0];
          if (!path.startsWith('/ng-native/agent/')) return next(request, response, rest);
          if (path !== '/ng-native/agent/poll' && !local(request)) {
            return send(response, 403, { error: 'The agent bridge answers only this machine.' });
          }
          if (path === '/ng-native/agent/metro-logs') {
            return send(response, 200, lines.slice(-Number(query(request, 'lines') ?? 200)));
          }
          return readBody(request).then((body) => {
            // Said plainly, so the app stops sending the answer that was too large.
            if (body === TOO_LARGE) return send(response, 413, { error: 'Too large.' });
            if (path === '/ng-native/agent/poll') return poll(body, response);
            if (path === '/ng-native/agent/command') return command(body, response);
            send(response, 404, { error: `No ${path}` });
          });
        };
      },
    },
  };
}

/** The connected apps as a list for a message: `ios and android`. */
function names(apps) {
  return apps.map((app) => app.platform || 'unknown').join(' and ');
}

let captured = null;

/** The lines this process writes from now on, without colour codes; they are printed as before. */
function captureOutput() {
  if (captured) return captured;
  const lines = (captured = []);
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    stream.write = (chunk, ...rest) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      for (const line of text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split(/\r?\n/)) {
        if (line.trim()) lines.push(line);
      }
      if (lines.length > LINE_LIMIT) lines.splice(0, lines.length - LINE_LIMIT);
      return write(chunk, ...rest);
    };
  }
  return lines;
}

/**
 * Whether a request came from a program on this machine: a loopback address, and neither forwarded
 * by a tunnel (`expo start --tunnel` connects from here for anyone) nor sent by a web page, which a
 * browser marks with an Origin.
 */
function local(request) {
  const address = request.socket?.remoteAddress ?? '';
  const headers = request.headers ?? {};
  if (headers['x-forwarded-for'] || headers['forwarded'] || headers['origin']) return false;
  return /^(127\.|::1$|::ffff:127\.)/.test(address);
}

function query(request, name) {
  return new URL(request.url, 'http://localhost').searchParams.get(name);
}

const TOO_LARGE = Symbol('too large');

/** A request's JSON body, null for none or for one that is not JSON, or TOO_LARGE. */
function readBody(request) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      // An answer holds a screen or some logs; anything far larger is read to its end and dropped.
      size += chunk.length;
      if (size <= BODY_LIMIT) chunks.push(Buffer.from(chunk));
    });
    request.on('end', () => {
      if (size > BODY_LIMIT) return resolve(TOO_LARGE);
      // Decoded whole: a character of several bytes can arrive split between two chunks.
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(text ? JSON.parse(text) : null);
      } catch {
        resolve(null);
      }
    });
  });
}

function send(response, status, value) {
  if (response.writableEnded) return;
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}

module.exports = { withAgentBridge };
