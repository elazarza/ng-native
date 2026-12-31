/**
 * A dev-only bridge that lets a coding agent read and drive the running app: what is on
 * screen as the engine committed it, with each node's frame, and presses and typing through the
 * engine's own event handler, as the device tests do.
 *
 * The app long-polls its own Metro (`withAgentBridge` in `@ng-native/testing/agent/metro`), so it
 * works wherever the bundle loads from, including an Android emulator through `adb reverse`.
 *
 * ```ts
 * // A require in the branch, not an import, so a release bundle leaves the bridge out.
 * const bridge = __DEV__
 *   ? (require('@ng-native/testing/agent') as typeof import('@ng-native/testing/agent'))
 *       .agentBridge(getFabricUIManager())
 *   : null;
 * const app = mount(rootTag, App, bridge?.fabric ?? getFabricUIManager(), options);
 * bridge?.start(app, { back: () => app.componentRef.injector.get(NativeNavigation).back() });
 * ```
 */
import { nextFrame, type FabricUIManager } from '@ng-native/fabric';
import type { MountResult } from '@ng-native/platform';
import { bindQueries, describeTree, hides, reachableChildren, withParents } from '../queries.ts';
import type { FakeFabricNode } from '../test-utils.ts';
import { controlEvents } from '../control-events.ts';
import { record, type Frame, type RecordedNode } from '../device/recorder.ts';

declare const require: (id: string) => unknown;

interface Command {
  /** Metro's name for the command, which its answer carries back. */
  id: string;
  name: string;
  args?: Record<string, unknown>;
}

export interface AgentBridgeOptions {
  /** The Metro to poll. Defaults to the one the bundle loaded from. */
  url?: string;
  /** Go back as the platform's back would: the app's router knows how, the bridge does not. */
  back?: () => void;
}

/** Props worth showing an agent: what identifies a node, and what it says or holds. */
const SHOWN = [
  'testID',
  'nativeID',
  'accessibilityRole',
  'role',
  'accessibilityLabel',
  'title',
  'placeholder',
  'value',
  'editable',
  'accessibilityState',
];

/** Views that only wrap their children: left out of the screen when they carry nothing shown. */
const WRAPPER =
  /^(View|RNSSafeAreaView|RNCSafeArea\w*|RNSScreenContainer|RNSScreenContentWrapper)$/;
const SCREEN = /^RNS(Modal)?Screen$/;
/** A tab of a native tab bar, under the name each platform commits it by. */
const TAB = /^RNSTabsScreen/;

const LOG_LIMIT = 200;
/** The most of one log entry that is kept: a logged object can be megabytes. */
const LOG_ENTRY_CHARS = 4000;
/** How long without a commit, since the action and once no screen is in transition, counts as settled. */
const QUIET_MS = 200;
/** How long an action waits for the app to settle before answering anyway. */
const SETTLE_LIMIT_MS = 5000;
/** How long the bridge waits before asking again a Metro that is unreachable or refused its poll. */
const RETRY_MS = 1000;
/** What a bare word in press or type is matched against, in order. */
const NAMED_BY = ['Text', 'LabelText', 'PlaceholderText'] as const;
const NAMED_BY_WORD = {
  Text: 'text',
  LabelText: 'accessibility label',
  PlaceholderText: 'placeholder',
};

export function agentBridge(real: FabricUIManager) {
  const recorder = record(real);
  const logs: { level: string; at: number; text: string }[] = [];
  const nodes = () => recorder.committed() as unknown as FakeFabricNode[];
  const queries = bindQueries(
    nodes,
    () => describeTree(nodes()),
    () => {},
  );
  let app: MountResult | null = null;
  let options: AgentBridgeOptions = {};
  let lastCommit = 0;
  // Angular's pending tasks: a navigation, a lazy route's load or an HTTP request keeps it false.
  let stable = true;
  let watching: { unsubscribe(): void } | undefined;
  let serving: { stop(): void } | undefined;

  // The engine's commits, timed: an action is answered once they stop.
  const fabric = new Proxy(recorder.fabric, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (key !== 'completeRoot' || typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        lastCommit = Date.now();
        return (value as (...a: unknown[]) => unknown)(...args);
      };
    },
  });

  const keep = (level: string, text: string) => {
    const kept =
      text.length > LOG_ENTRY_CHARS
        ? `${text.slice(0, LOG_ENTRY_CHARS)} ... (${text.length - LOG_ENTRY_CHARS} more characters)`
        : text;
    logs.push({ level, at: Date.now(), text: kept });
    if (logs.length > LOG_LIMIT) logs.shift();
  };
  /** What `stop` undoes: listening to the console and to uncaught errors, and AppState's listeners. */
  const restore: (() => void)[] = [listen(keep)];
  const covered = watchCover(restore);

  /**
   * What is in front, by the rules the queries follow: the screens a stack does not cover, the tab
   * a tab bar shows, and no hidden view.
   */
  const inFront = (node: RecordedNode): RecordedNode[] =>
    reachableChildren(node as unknown as FakeFabricNode) as unknown as RecordedNode[];
  /** The committed roots, with each node's parent set for those rules to read. */
  const roots = (): RecordedNode[] => {
    const committed = recorder.committed();
    withParents(committed as unknown as FakeFabricNode[]);
    return committed;
  };

  /**
   * The screen the user is on: the innermost screen in front and its header's title, or the tab a
   * tab bar shows and its title where that tab has no stack of its own.
   */
  const front = (): { tag: number; title: string } | null => {
    let found: { tag: number; title: string } | null = null;
    const walk = (list: readonly RecordedNode[]) => {
      for (const node of list) {
        if (SCREEN.test(node.viewName)) {
          const header = node.children.find((c) => c.viewName === 'RNSScreenStackHeaderConfig');
          found = { tag: node.reactTag, title: String(header?.props['title'] ?? '') };
        } else if (TAB.test(node.viewName) && inFront(node).length) {
          found = { tag: node.reactTag, title: String(node.props['title'] ?? '') };
        }
        walk(inFront(node));
      }
    };
    walk(roots());
    return found;
  };

  interface Screen {
    lines: string[];
    hidden: number;
  }

  /**
   * One line per view that matters: name, identifying props, its id to act on, and its frame.
   * Unless `all`, only what is in front and inside the window, with wrappers folded away and a
   * paragraph's text on its own line.
   */
  const read = (all: boolean): Screen => {
    const top = roots();
    const window = top[0] ? recorder.frameOf(top[0]) : null;
    const screen: Screen = { lines: [], hidden: 0 };
    const visit = (list: readonly RecordedNode[], depth: number): void => {
      for (const node of list) (all ? visitAll : visitInFront)(node, depth);
    };
    const visitAll = (node: RecordedNode, depth: number) => {
      screen.lines.push(line(node, depth, recorder.frameOf(node)));
      visit(node.children, depth + 1);
    };
    const visitInFront = (node: RecordedNode, depth: number) => {
      const frame = recorder.frameOf(node);
      if (window && frame && !overlaps(frame, window)) {
        screen.hidden += count(node);
        return;
      }
      const children = inFront(node);
      screen.hidden += count(node) - 1 - children.reduce((n, c) => n + count(c), 0);
      if (node.viewName === 'Paragraph') {
        screen.lines.push(
          `${'  '.repeat(depth)}Text ${JSON.stringify(text(node))}${shown(node)} #${node.reactTag}${at(frame)}`,
        );
      } else if (!shown(node) && WRAPPER.test(node.viewName) && children.length <= 1) {
        visit(children, depth);
      } else {
        screen.lines.push(line(node, depth, frame));
        visit(children, depth + 1);
      }
    };
    if (all) visit(top, 0);
    else {
      // A hidden view at the root has no parent to leave it out.
      const shownRoots = top.filter((root) => !hides(root as unknown as FakeFabricNode));
      for (const root of top) if (!shownRoots.includes(root)) screen.hidden += count(root);
      visit(shownRoots, 0);
    }
    return screen;
  };

  /**
   * Run the app until it has settled: no pending task, no screen in transition and no commit for a
   * moment.
   */
  const settle = async (): Promise<number> => {
    const began = Date.now();
    do {
      app?.applicationRef.tick();
      await nextFrame();
    } while (
      // Quiet since the action too: a navigation commits a little after the press that starts it.
      (!stable || recorder.busy() || Date.now() - Math.max(lastCommit, began) < QUIET_MS) &&
      Date.now() - began < SETTLE_LIMIT_MS
    );
    return Date.now() - began;
  };

  /** Do something to the app, wait for it to settle, and say what changed. */
  const act = async (done: string, action: () => void): Promise<string> => {
    const before = read(false).lines;
    const screenBefore = front();
    action();
    const took = await settle();
    const after = read(false).lines;
    const added = missing(after, before);
    const removed = missing(before, after);
    const screenAfter = front();
    const parts = [`${done}. Settled in ${took} ms`];
    if (took >= SETTLE_LIMIT_MS) parts[0] = `${done}. Still busy after ${took} ms`;
    if (screenAfter && screenAfter.tag !== screenBefore?.tag)
      parts.push(
        `a different screen is in front${screenAfter.title ? `: "${screenAfter.title}"` : ''}`,
      );
    parts.push(
      added || removed
        ? `${added} lines of the screen are new and ${removed} are gone`
        : 'nothing on screen changed',
    );
    return `${parts.join('; ')}.`;
  };

  const target = (args: Record<string, unknown> = {}): FakeFabricNode => {
    if (typeof args['id'] === 'number') {
      const id = args['id'];
      // An id read before a navigation can name a view that has since been covered or hidden.
      const node = reachableNow().find((one) => one.reactTag === id);
      if (node) return node as unknown as FakeFabricNode;
      throw new Error(
        recorder.current(id)
          ? `The view #${id} is hidden or behind what is in front now. Read the screen again.`
          : `No view #${id} on screen now. Read the screen again.`,
      );
    }
    if (typeof args['name'] === 'string') return named(args['name']);
    const by = String(args['by'] ?? 'Text');
    const query = (queries as unknown as Record<string, (...a: unknown[]) => FakeFabricNode>)[
      `getBy${by}`
    ];
    if (!query) throw new Error(`Unknown query getBy${by}`);
    try {
      return query(...((args['query'] as unknown[]) ?? []));
    } catch (error) {
      throw brief(error);
    }
  };

  /** A view and what is in front under it. */
  const withInFront = (node: RecordedNode): RecordedNode[] => [
    node,
    ...inFront(node).flatMap(withInFront),
  ];
  /**
   * Every view someone could see or reach now. A tab the bar is not showing is among them as the
   * bar's item, and what it holds is not.
   */
  const reachableNow = (): RecordedNode[] =>
    roots()
      .filter((root) => !hides(root as unknown as FakeFabricNode))
      .flatMap(withInFront);
  /** The tabs of the tab bars in front: each is its bar's item, whether or not it is selected. */
  const tabItems = (): RecordedNode[] => reachableNow().filter((node) => TAB.test(node.viewName));

  /** What a tab bar shows, and the count native keeps of its changes. */
  interface BarState {
    key: unknown;
    provenance: number;
    /** The app's request when this was noted: a different one since is newer. */
    request: unknown;
  }
  /**
   * What each tab bar last said it shows, by its instance handle, which goes when the bar does.
   * Native says so after a tap and after doing what the app asked, and a press here counts as a
   * tap: the app's own request trails behind both while a navigation is still running.
   */
  const bars = new WeakMap<object, BarState>();
  const handleOf = (node: RecordedNode): object | null => {
    const handle = recorder.instanceOf(node);
    return typeof handle === 'object' ? handle : null;
  };
  const barState = (bar: RecordedNode): BarState => {
    const request = bar.props['navStateRequest'] as
      { selectedScreenKey?: unknown; baseProvenance?: number } | undefined;
    const handle = handleOf(bar);
    const known = handle ? bars.get(handle) : undefined;
    if (known && known.request === request) return known;
    // The app has asked for a tab since the bar last spoke, or the bar has not spoken yet. The
    // count never goes back: native's own, once reported, is ahead of the one the app sent.
    return {
      key: request?.selectedScreenKey,
      provenance: Math.max(known?.provenance ?? 0, request?.baseProvenance ?? 0),
      request,
    };
  };
  const noteBar = (bar: RecordedNode, key: unknown, provenance: number): void => {
    const handle = handleOf(bar);
    if (handle) bars.set(handle, { key, provenance, request: bar.props['navStateRequest'] });
  };
  recorder.watch((instanceHandle, type, event) => {
    if (type !== 'topTabSelected') return;
    const bar = everyNode(recorder.committed()).find(
      (node) => recorder.instanceOf(node) === instanceHandle,
    );
    const said = event as { selectedScreenKey?: unknown; provenance?: unknown } | null;
    if (bar) noteBar(bar, said?.selectedScreenKey, Number(said?.provenance ?? 0));
  });

  /** A tap on a tab, as its bar tells the app of one. */
  const pressTab = (bar: RecordedNode, tab: RecordedNode): Promise<string> => {
    const state = barState(bar);
    const key = tab.props['screenKey'];
    return act(`Pressed the tab #${tab.reactTag}`, () => {
      noteBar(bar, key, state.provenance);
      recorder.emit(bar.reactTag, 'topTabSelected', {
        selectedScreenKey: key,
        provenance: state.provenance,
        // A tap on the tab the bar already shows, which the app does not take for a tap back.
        isRepeated: key === state.key,
        actionOrigin: 'user',
      });
    });
  };

  /** The one text field at or under a view, among what is in front. */
  const fieldOf = (node: FakeFabricNode): RecordedNode => {
    const fields = withInFront(node as unknown as RecordedNode).filter((one) =>
      /TextInput/.test(one.viewName),
    );
    if (!fields.length) throw new Error(`No text field at or under #${node.reactTag}`);
    if (fields.length > 1)
      throw new Error(
        `${fields.length} text fields are under #${node.reactTag}: ${fields.map((one) => `#${one.reactTag}`).join(', ')}. Use one's number.`,
      );
    return fields[0]!;
  };

  /**
   * The one view a word names: by its text, else its accessibility label, else its placeholder,
   * else the title of a tab in a native tab bar.
   */
  const named = (name: string): FakeFabricNode => {
    for (const by of NAMED_BY) {
      const hits = (queries as unknown as Record<string, (n: string) => FakeFabricNode[]>)[
        `queryAllBy${by}`
      ]!(name);
      if (hits.length === 1) return hits[0]!;
      if (hits.length > 1)
        throw new Error(
          `${hits.length} views have the ${NAMED_BY_WORD[by]} "${name}": ${hits.map((n) => `#${n.reactTag}`).join(', ')}. Use one's number from the screen.`,
        );
    }
    const tabs = tabItems().filter((tab) => tab.props['title'] === name);
    if (tabs.length === 1) return tabs[0] as unknown as FakeFabricNode;
    if (tabs.length > 1)
      throw new Error(
        `${tabs.length} tabs have the title "${name}": ${tabs.map((n) => `#${n.reactTag}`).join(', ')}. Use one's number from the screen.`,
      );
    throw new Error(
      `No view has the text, accessibility label or placeholder "${name}". Read the screen and use a view's number.`,
    );
  };

  const commands: Record<string, (args: Record<string, unknown>) => Promise<unknown> | unknown> = {
    screen: (args) => {
      const all = args['all'] === true;
      const screen = read(all);
      const where = front();
      const head = where?.title ? [`Screen in front: "${where.title}"`] : [];
      const tail = screen.hidden
        ? [
            `(${screen.hidden} more views are off screen or behind what is in front: screen with all shows them)`,
          ]
        : [];
      return [...head, ...screen.lines, ...tail].join('\n');
    },
    find: (args) => {
      const by = String(args['by'] ?? 'Text');
      const query = (queries as unknown as Record<string, (...a: unknown[]) => FakeFabricNode[]>)[
        `queryAllBy${by}`
      ];
      if (!query) throw new Error(`Unknown query queryAllBy${by}`);
      return query(...((args['query'] as unknown[]) ?? [])).map((node) => ({
        id: node.reactTag,
        view: node.viewName,
        frame: recorder.measure(node.reactTag),
      }));
    },
    press: (args) => {
      const node = target(args);
      roots();
      const bar = TAB.test(node.viewName) ? node.parent : undefined;
      // A tab is its bar's item, which native draws: a tap on one reaches the app as the bar
      // saying which tab was selected.
      if (bar) return pressTab(bar as unknown as RecordedNode, node as unknown as RecordedNode);
      return act(`Pressed #${node.reactTag}`, () => {
        const point = {
          identifier: 0,
          target: node.reactTag,
          pageX: 0,
          pageY: 0,
          locationX: 0,
          locationY: 0,
          timestamp: Date.now(),
        };
        recorder.emit(node.reactTag, 'topTouchStart', {
          ...point,
          touches: [point],
          changedTouches: [point],
        });
        recorder.emit(node.reactTag, 'topTouchEnd', {
          ...point,
          touches: [],
          changedTouches: [point],
        });
        // A native button or switch fires its own press or flip, which the responder never hears.
        const instanceHandle = recorder.instanceOf(node as unknown as RecordedNode);
        for (const [type, event] of controlEvents({ ...node, instanceHandle } as FakeFabricNode))
          recorder.emit(node.reactTag, type, { target: node.reactTag, ...event });
      });
    },
    type: (args) => {
      const field = fieldOf(target(args));
      if (field.props['editable'] === false)
        throw new Error(`The text field #${field.reactTag} is not editable.`);
      const asked = String(args['text'] ?? '');
      // A field takes no more than its maxLength, whatever is typed.
      const limit = field.props['maxLength'];
      const typed = typeof limit === 'number' ? asked.slice(0, limit) : asked;
      const cut =
        typed.length < asked.length ? ` the first ${typed.length} characters, its maxLength,` : '';
      const submit = args['submit'] === true;
      return act(
        submit
          ? `Typed${cut} into #${field.reactTag} and pressed return`
          : `Typed${cut} into #${field.reactTag}`,
        () => {
          const count = Number(field.props['mostRecentEventCount'] ?? 0) + 1;
          recorder.emit(field.reactTag, 'topChange', {
            target: field.reactTag,
            text: typed,
            eventCount: count,
          });
          if (submit)
            recorder.emit(field.reactTag, 'topSubmitEditing', {
              target: field.reactTag,
              text: typed,
            });
        },
      );
    },
    back: () => {
      const back = options.back;
      if (!back) throw new Error('This app did not give the bridge a back: pass one to start().');
      return act('Went back', back);
    },
    logs: (args) => {
      const since = Number(args['since'] ?? 0);
      return logs.filter((entry) => entry.at > since);
    },
    reload: () => {
      // The platform's own reload where it set one: it leaves the router's history for the app that
      // comes back, and reloads through Expo where DevSettings alone does not.
      const hook = (globalThis as { __angularNativeReload?: () => void }).__angularNativeReload;
      const devSettings = native()?.DevSettings;
      const reload = hook ?? (devSettings && (() => devSettings.reload()));
      if (!reload) throw new Error('Nothing here can reload the app.');
      setTimeout(reload, 50);
      return 'Reloading. The bridge reconnects once the new bundle mounts.';
    },
  };

  const stop = (): void => {
    serving?.stop();
    watching?.unsubscribe();
    recorder.stop();
    for (const put of restore.splice(0)) put();
  };

  return {
    fabric,
    start(mounted: MountResult, given: AgentBridgeOptions = {}): void {
      app = mounted;
      options = given;
      watching?.unsubscribe();
      watching = mounted.applicationRef.isStable?.subscribe((value) => (stable = value));
      serving?.stop();
      serving = serve(given.url ?? metroUrl(), commands, covered);
      mounted.applicationRef.onDestroy?.(stop);
    },
    /** Stop polling and put back the console and error handler. The app's destroy calls it too. */
    stop,
  };
}

interface ReactNative {
  DevSettings?: { reload(): void };
  AppState?: {
    currentState?: string;
    addEventListener?(
      type: string,
      listener: (state?: string) => void,
    ): { remove?(): void } | undefined;
  };
  NativeModules: Record<string, { getConstants?: () => { scriptURL?: string } } | undefined>;
  Platform?: { OS: string };
}

/** React Native, or null in Node where it is absent. */
function native(): ReactNative | null {
  try {
    return require('react-native') as ReactNative;
  } catch {
    return null;
  }
}

/**
 * Whether something the committed tree cannot show is in front of the app. iOS makes the app
 * inactive under a system alert, Control Center or the app switcher; Android keeps it active and
 * reports the window losing focus instead, under a system dialog or the notification shade.
 */
function watchCover(restore: (() => void)[]): () => string | null {
  const reactNative = native();
  const appState = reactNative?.AppState;
  let focused = true;
  // Android only: iOS has no focus events, and asking for them raises a red box there.
  if (reactNative?.Platform?.OS === 'android') {
    for (const [type, value] of [
      ['blur', false],
      ['focus', true],
    ] as const) {
      const listening = appState?.addEventListener?.(type, () => (focused = value));
      restore.push(() => listening?.remove?.());
    }
  }
  return () => {
    const state = appState?.currentState;
    if (state && state !== 'active')
      return `The app is ${state}: a system alert, another app or the lock screen is in front of it, so what the screen shows may be covered. A screenshot shows what is.`;
    if (!focused)
      return 'The app window has lost focus: a system dialog or the notification shade is over it. A screenshot shows what is.';
    return null;
  };
}

/** The props worth showing that a view has, as ` key=value` pairs. */
function shown(node: RecordedNode): string {
  return SHOWN.filter((key) => node.props[key] != null && node.props[key] !== '')
    .map((key) => ` ${key}=${JSON.stringify(node.props[key])}`)
    .join('');
}

/** A view's line: name, a raw text's text, the props shown, its id, and its frame. */
function line(node: RecordedNode, depth: number, frame: Frame | null): string {
  const raw = node.viewName === 'RawText' ? ` ${JSON.stringify(node.props['text'])}` : '';
  return `${'  '.repeat(depth)}${node.viewName}${raw}${shown(node)} #${node.reactTag}${raw ? '' : at(frame)}`;
}

/** How many of `lines` are not in `other`, counting repeats. */
function missing(lines: readonly string[], other: readonly string[]): number {
  const left = new Map<string, number>();
  for (const line of other) left.set(line, (left.get(line) ?? 0) + 1);
  let count = 0;
  for (const line of lines) {
    const n = left.get(line) ?? 0;
    if (n) left.set(line, n - 1);
    else count++;
  }
  return count;
}

function overlaps(a: Frame, b: Frame): boolean {
  // A view with no size of its own can still draw children outside itself.
  if (a.width <= 0 || a.height <= 0) return true;
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function at(frame: Frame | null): string {
  return frame
    ? ` [${Math.round(frame.x)},${Math.round(frame.y)} ${Math.round(frame.width)}x${Math.round(frame.height)}]`
    : '';
}

function count(node: RecordedNode): number {
  return 1 + node.children.reduce((n, child) => n + count(child), 0);
}

function text(node: RecordedNode): string {
  return node.viewName === 'RawText'
    ? String(node.props['text'] ?? '')
    : node.children.map(text).join('');
}

function everyNode(list: readonly RecordedNode[]): RecordedNode[] {
  return list.flatMap((node) => [node, ...everyNode(node.children)]);
}

function show(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** What one bridge's polling shares from poll to poll. */
interface Link {
  url: string;
  commands: Record<string, (args: Record<string, unknown>) => unknown>;
  covered: () => string | null;
  signal: AbortSignal;
  /** Whether Metro's refusal has been said: it is said once, not at every poll. */
  refused: boolean;
}

/**
 * Long-poll Metro for commands and answer each, until stopped. The poll names this app and its
 * platform, so Metro can tell an iOS simulator from an Android emulator on the same server.
 */
function serve(
  url: string,
  commands: Link['commands'],
  covered: () => string | null,
): { stop(): void } {
  // Aborting the poll in flight tells Metro at once that this app has gone.
  const stopping = new AbortController();
  const link: Link = { url, commands, covered, signal: stopping.signal, refused: false };
  const app = Math.random().toString(36).slice(2);
  const platform = native()?.Platform?.OS ?? 'node';
  void (async () => {
    let reply: unknown = null;
    while (!stopping.signal.aborted) reply = await answer(link, { app, platform, reply });
  })();
  return { stop: () => stopping.abort() };
}

const retryLater = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, RETRY_MS));

/** One poll: send the last answer, wait for a command, and run it. Its answer is the next poll's. */
async function answer(
  link: Link,
  poll: { app: string; platform: string; reply: unknown },
): Promise<unknown> {
  let command: Command | null;
  try {
    const response = await fetch(`${link.url}/ng-native/agent/poll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(poll),
      signal: link.signal,
    });
    if (response.status === 413) return tooLarge(poll.reply);
    if (!response.ok) return await refused(link, response.status);
    command = (await response.json()) as Command | null;
  } catch {
    if (!link.signal.aborted) await retryLater();
    // Metro is unreachable for now: send the same answer once it is back.
    return poll.reply;
  }
  // A command that came as the app was destroyed: the app it would act on has gone.
  if (!command || link.signal.aborted) return null;
  const notice = link.covered() ?? undefined;
  try {
    const run = link.commands[command.name];
    if (!run) throw new Error(`Unknown command ${command.name}`);
    return { id: command.id, result: await run(command.args ?? {}), notice };
  } catch (error) {
    return {
      id: command.id,
      error: error instanceof Error ? error.message : String(error),
      notice,
    };
  }
}

/**
 * Metro refused the poll: most often it was started without `withAgentBridge`, and has no such
 * route. Said once for this bridge, then asked again after each wait, so a Metro restarted with it
 * is found. Metro
 * has not taken the answer and never will, so it is not sent again.
 */
async function refused(link: Link, status: number): Promise<null> {
  if (!link.refused) {
    link.refused = true;
    console.warn(
      `[ng-native] The agent bridge got ${status} from Metro at ${link.url}. Wrap its config with withAgentBridge from @ng-native/testing/agent/metro and restart it.`,
    );
  }
  await retryLater();
  return null;
}

/** The Metro the bundle came from, which `withAgentBridge` serves the bridge on. */
function metroUrl(): string {
  const reactNative = native();
  const script = reactNative?.NativeModules['SourceCode']?.getConstants?.().scriptURL ?? '';
  return (
    /^https?:\/\/[^/]+/.exec(script)?.[0] ??
    `http://${reactNative?.Platform?.OS === 'android' ? '10.0.2.2' : '127.0.0.1'}:8081`
  );
}

/** A query's failure without the tree it prints for a test: an agent reads the screen instead. */
function brief(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`${message.split('\n\n')[0]} Read the screen and use a view's number.`);
}

/** In place of an answer Metro refused for its size: one that says so, for the same command. */
function tooLarge(reply: unknown): unknown {
  const id = (reply as { id?: string } | null)?.id;
  return id === undefined
    ? null
    : { id, error: 'The answer was too large to send. Ask for less: screen without all.' };
}

interface ErrorUtils {
  getGlobalHandler(): (error: unknown, fatal?: boolean) => void;
  setGlobalHandler(handler: (error: unknown, fatal?: boolean) => void): void;
}

/** Every bridge now listening to the console and to uncaught errors, in this runtime. */
const listeners = new Set<(level: string, text: string) => void>();
let unwrap: (() => void) | null = null;

/**
 * Hear what the console prints and what is thrown uncaught, until the function answered is called.
 * The console and the error handler are wrapped once for all bridges and put back when the last
 * stops, in whatever order they stop.
 */
function listen(listener: (level: string, text: string) => void): () => void {
  listeners.add(listener);
  unwrap ??= wrapConsole();
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    unwrap?.();
    unwrap = null;
  };
}

function wrapConsole(): () => void {
  const tell = (level: string, text: string) => listeners.forEach((one) => one(level, text));
  const undo: (() => void)[] = [];
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    const original = console[level];
    const wrapped = (...values: unknown[]) => {
      tell(level, values.map(show).join(' '));
      original.apply(console, values);
    };
    console[level] = wrapped;
    // Left alone if something else has wrapped it since: putting ours back would drop theirs.
    undo.push(() => {
      if (console[level] === wrapped) console[level] = original;
    });
  }
  const errorUtils = (globalThis as { ErrorUtils?: ErrorUtils }).ErrorUtils;
  const previous = errorUtils?.getGlobalHandler();
  errorUtils?.setGlobalHandler((error, fatal) => {
    tell(
      fatal ? 'fatal' : 'error',
      error instanceof Error ? `${error.message}\n${error.stack}` : show(error),
    );
    previous?.(error, fatal);
  });
  if (previous) undo.push(() => errorUtils?.setGlobalHandler(previous));
  return () => undo.forEach((put) => put());
}
