import {
  desktopLayoutFileSchema,
  type DesktopLayout,
  type DesktopLayoutIntent
} from "@planweave-ai/runtime";
import { desktopLayoutIntentSchema } from "@planweave-ai/runtime/browser";

const layoutBridgeValueSchema = desktopLayoutFileSchema.extend({
  layoutBase: desktopLayoutFileSchema.optional()
});
export const layoutIntentBridgeSchema = desktopLayoutIntentSchema
  .safeExtend({
    base: layoutBridgeValueSchema.transform(({ layoutBase: _layoutBase, ...layout }) => layout)
  })
  .optional();

export function parseLayoutWrite(
  input: unknown,
  intent: unknown
): [DesktopLayout, DesktopLayoutIntent | undefined] {
  const layoutIntent = layoutIntentBridgeSchema.parse(intent);
  const { layoutBase, ...layout } = layoutBridgeValueSchema.parse(input);
  return [layout, layoutIntent ?? (layoutBase && { base: layoutBase })];
}

export function parseDependencyLayoutWrite(
  input: unknown,
  intent: unknown
): [DesktopLayout | undefined, DesktopLayoutIntent | undefined] {
  return input === undefined
    ? [undefined, layoutIntentBridgeSchema.parse(intent)]
    : parseLayoutWrite(input, intent);
}

export function layoutBridgeValue(layout: DesktopLayout) {
  return {
    ...layout,
    layoutBase: { ...layout, nodes: layout.nodes.map((node) => ({ ...node })) }
  };
}
