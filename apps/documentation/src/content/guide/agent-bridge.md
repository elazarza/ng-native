---
title: Letting an agent drive an app
summary: Give a coding agent the running app's screen, presses, typing and logs, through Metro.
---

# Letting an agent drive an app

A coding agent that changes an app cannot see the result unless something shows it. The agent
bridge in `@ng-native/testing` lets it read what the app shows, as the native views Angular Native
committed, press and type the way the in-app tests do, go back, and read the app's console and
Metro's output. It runs in a development build only, on an iOS simulator, an Android emulator or a
phone, through the Metro the app already loads from.

## Setup

Add `withAgentBridge` to `metro.config.js`, outermost:

```js
const { withAgentBridge } = require('@ng-native/testing/agent/metro');

module.exports = withAgentBridge(config);
```

Start the bridge in `src/main.ts`, around `mount()`. The `require` inside the `__DEV__` check keeps
it out of a release bundle; an `import` at the top of the file would bundle it into every build:

```ts
import { NativeNavigation } from '@ng-native/router';

AppRegistry.registerRunnable('main', ({ rootTag }) => {
  const bridge = __DEV__
    ? (
        require('@ng-native/testing/agent') as typeof import('@ng-native/testing/agent')
      ).agentBridge(getFabricUIManager())
    : null;
  const app = mount(Number(rootTag), App, bridge?.fabric ?? getFabricUIManager(), {
    // ...the options the app already passes
  });
  bridge?.start(app, { back: () => app.componentRef.injector.get(NativeNavigation).back() });
});
```

`back` is what the bridge's `back` command calls. An app without `@ng-native/router` passes its own,
or none.

An app that mounts more than one surface gives the first one it mounts a bridge's `fabric`. Once a
surface has mounted on `getFabricUIManager()` itself, `press` and `type` answer that they cannot be
sent until the app is reloaded.

Then tell the agent about it. Claude Code:

```sh
claude mcp add ng-native -- npx ng-native-agent mcp
```

Cursor, in `.cursor/mcp.json`:

```json
{ "mcpServers": { "ng-native": { "command": "npx", "args": ["ng-native-agent", "mcp"] } } }
```

An agent without MCP runs the same commands in a shell: `npx ng-native-agent screen`.

## The smallest useful example

With the app running, `screen` shows what is in front, one native view a line, each with an id and
its frame in points:

```sh
npx ng-native-agent screen
```

```
Screen in front: "Angular Native"
RNCSafeAreaProvider #1073741828 [0,0 427x952]
  RNSScreenStack #1073742488 [0,0 427x952]
    RNSScreen #1073742486 [0,0 427x844]
      ScrollView #1073742482 [0,108 427x844]
        View #1073742480 [0,108 427x5563]
          View #1073741844 [20,173 387x67]
            Text "Feed" #1073741838 [196,187 35x22]
  ...
(278 more views are off screen or behind what is in front: screen with all shows them)
```

A press waits for the app to settle and says what changed:

```sh
npx ng-native-agent press Feed
```

```
Pressed #1073741838. Settled in 2910 ms; a different screen is in front: "Feed"; 69 lines of the screen are new and 32 are gone.
```

## Commands

| Command                         | What it does                                                                       |
| ------------------------------- | ---------------------------------------------------------------------------------- |
| `screen [--all]`                | The views in front and inside the window; `--all` shows every committed view       |
| `find <query> <args>`           | A Testing Library query, such as `find Role '["button",{"name":"Save"}]'`          |
| `press <view>`                  | Presses a view, or a tab of a native tab bar, then waits for the app to settle     |
| `type <view> <text> [--submit]` | Replaces the text of the field at or under a view; `--submit` also presses return  |
| `back`                          | Calls the `back` the app gave `start()`                                            |
| `logs`                          | The app's console output and uncaught errors                                       |
| `metro-logs`                    | What Metro printed: bundling errors and the CSS declarations it dropped            |
| `screenshot [file.png]`         | A screenshot of the booted iOS simulator, or else of the Android device `adb` sees |
| `reload`                        | Reloads the JavaScript bundle                                                      |
| `mcp`                           | All of the above as an MCP server on stdio                                         |

A view is named by its id from `screen` or `find`, as in `press 42`, or by a word that is the
text, accessibility label or placeholder of exactly one view, as in `press Save` or
`type Message "hello"`. `press --text Save` matches the text only. A tab of a native tab bar is
named by its title, as in `press Search`. An id read before a navigation is refused once its view
is hidden, under a screen that covers it or in a tab the bar no longer shows.

`press` on a native button or switch also sends the press or the flip the control sends, unless it
is disabled. `type` needs one text field at or under the view and lists the ids when there are
more. It refuses a field that is not editable, and types no more than the field's `maxLength`.

The app is settled once Angular has no pending task (a navigation or a lazy route still loading
counts), no screen is in transition, and nothing has committed for 200 ms. A command stops waiting
about 5 seconds after its action and says the app was still busy. An app that does not answer at
all, such as one in the background, fails the command after 30 seconds.

`METRO_URL` points the command line at a Metro other than `http://localhost:8081`. When an iOS
app and an Android app share one Metro, `--platform ios` or `--platform android` picks one.

## What it reads and what it does not

- `press` and `type` send what a touch or a keystroke sends Angular Native, not a touch to the
  native view, so native gesture recognisers do not see them. Use
  [end-to-end tests](/packages/testing/end-to-end) for a gesture.
- The native header's title shows in `screen`, `back` covers its back button, and `press` covers
  the items of a native tab bar. Other native chrome, such as a header button or a system alert,
  is not a view the app committed: `screenshot` shows it.
- When something covers the app, every answer starts with a note saying so. On iOS that is the app
  being inactive, under a system alert or Control Center; on Android, the app's window losing focus,
  under a system dialog or the notification shade.

Commands and Metro's output answer only requests from the machine Metro runs on. A phone on the
network can still connect its app to the bridge.

## Platform differences

`screenshot` uses `xcrun simctl` for an iOS simulator and `adb` for an Android emulator or a device
connected by USB. It cannot take a screenshot of an iPhone. With more than one Android device
attached, `ANDROID_SERIAL` picks the one `adb` uses.

[Pangular Inspector](/guide/inspector) shows the Angular side of a running app: components,
signals, injectors and stores. The two can run side by side.
