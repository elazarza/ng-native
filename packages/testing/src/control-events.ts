/**
 * What a native control fires of its own when a finger lifts on it, which the responder never
 * hears: `fireEvent.press` sends these after the touch's end, and so does the agent bridge.
 */
import { expoUiButtonPress, expoUiDisabled, isExpoUiButton } from './expo-ui-button.ts';
import { expoUiToggleFlip } from './expo-ui-toggle.ts';
import type { FakeFabricNode } from './test-utils.ts';

/** A `<switch>`, under either of the names the platforms commit it by. */
const isSwitch = (node: FakeFabricNode): boolean =>
  node.viewName === 'Switch' || node.viewName === 'AndroidSwitch';

/**
 * The events a press on the node, as last committed, ends with: on `@expo/ui`'s button or switch
 * the press or flip SwiftUI or Compose fires, and on a native button or switch the press or flip
 * AppKit, UIKit or Android fires, which a disabled one does not.
 */
export function controlEvents(current: FakeFabricNode): [string, Record<string, unknown>][] {
  const events: [string, Record<string, unknown>][] = [];
  if (isExpoUiButton(current) && !expoUiDisabled(current)) events.push([expoUiButtonPress(), {}]);
  // NSButton and UIButton send their own press, which a disabled one does not.
  if (current.viewName === 'NgNativeButton' && current.props['enabled'] !== false) {
    events.push(['topButtonPress', {}]);
  }
  // UISwitch, Android's switch and NSSwitch flip and send the new value, which a disabled one
  // does not (`<switch>` commits `disabled` and Android's `enabled` together). What the switch
  // shows is the value last committed: a flip the app refused was put back with a command, and
  // one it took was committed.
  if (isSwitch(current) && current.props['disabled'] !== true) {
    events.push(['topChange', { value: current.props['value'] !== true }]);
  }
  const flip = expoUiToggleFlip(current);
  if (flip) events.push(flip);
  return events;
}
