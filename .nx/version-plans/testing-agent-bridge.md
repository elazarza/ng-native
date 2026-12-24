---
__default__: patch
---

`@ng-native/testing` adds an agent bridge, so a coding agent can read what a running development build shows and press, type, go back and read the app's and Metro's logs, from the `ng-native-agent` command line or as an MCP server.

`withAgentBridge` from `@ng-native/testing/agent/metro` serves it on the app's own Metro, and `agentBridge` from `@ng-native/testing/agent` connects the app, in a `__DEV__` branch of `src/main.ts`. `screen` lists the native views in front and inside the window, each with an id and its frame. `press` and `type` go through the same event path as the in-app tests, take an id or a word that is one view's text, accessibility label or placeholder, and answer once the app has settled with what changed. Commands and Metro's output answer only requests from the machine Metro runs on. `screenshot` uses `xcrun simctl` for an iOS simulator and `adb` for Android. See Letting an agent drive an app in the guide.
