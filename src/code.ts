import {
  analyzeNodeCoreAsync,
  composeAnalysisPayload,
  type AnalysisCore
} from './core/analyze';
import { generateDesignDoc, type DesignDocFrame } from './core/designdoc';
import { parseDesignMd } from './core/parsedesignmd';
import { generateHtml, type HtmlNode } from './core/htmldoc';
import { formatVariableValue, loadAnnotationCategories, solidHex } from './core/extract';
import type { DesignTreeNode, DesignTreeTrack, TextRun } from './shared/designtree';
import { isScreenLikeNode } from './core/intent';
import { HandEditLog, type HandEditChange } from './handEdits';
import type { EmptyAnalysis, Mode } from './core/types';
import type { ToPluginMessage, ToUIMessage } from './shared/messages';

const DEFAULT_MODE: Mode = 'system-first';
const PANEL_SIZE = {
  width: 400,
  height: 320
};

// ---- Console capture (backs the console_logs bridge tool) ----
// Override console.* into a ring buffer so the bridge can return the plugin's
// own logs for debugging. The UI iframe forwards its logs here too (UI_CONSOLE_LOG).
interface LogEntry {
  ts: number;
  level: string;
  source: 'sandbox' | 'ui';
  text: string;
}
const LOG_BUFFER_MAX = 1000;
const logBuffer: LogEntry[] = [];

function pushLog(level: string, source: 'sandbox' | 'ui', text: string): void {
  logBuffer.push({ ts: Date.now(), level, source, text });
  if (logBuffer.length > LOG_BUFFER_MAX) {
    logBuffer.splice(0, logBuffer.length - LOG_BUFFER_MAX);
  }
}

function formatLogArg(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

(function captureConsole(): void {
  const c = console as unknown as Record<string, ((...a: unknown[]) => void) | undefined>;
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    const original = c[level]?.bind(console);
    c[level] = (...args: unknown[]) => {
      try {
        pushLog(level, 'sandbox', args.map(formatLogArg).join(' '));
      } catch {
        // never let logging break the plugin
      }
      if (original) original(...args);
    };
  }
})();

interface AnalysisCache {
  selectionSignature: string;
  primaryNodeId: string;
  linkBase?: string;
  core: AnalysisCore;
}

let activeMode: Mode = DEFAULT_MODE;
let fallbackLinkBase: string | undefined;
let cache: AnalysisCache | null = null;
let annotationCategoryId: string | undefined;
let activeAnalysisToken = 0;
let lastFocusedNodeId: string | undefined;

function parseFigmaLinkBase(input: string): string | undefined {
  const value = input.trim();
  if (!value) {
    return undefined;
  }

  const base = value.split(/[?#]/)[0];
  if (!base) {
    return undefined;
  }

  if (!/^https:\/\/www\.figma\.com\/(design|file)\//.test(base)) {
    return undefined;
  }

  return base;
}

function toEmptyAnalysis(mode: Mode, message?: string): EmptyAnalysis {
  return {
    hasSelection: false,
    mode,
    flowCapable: false,
    message: message ?? 'Select a frame, instance or section.'
  };
}

function postToUI(message: ToUIMessage): void {
  figma.ui.postMessage(message);
}

function getSelectionSignature(selection: readonly SceneNode[]): string {
  return selection
    .map((node) => node.id)
    .sort((a, b) => a.localeCompare(b))
    .join('|');
}

function hasPrototypeLinkReaction(node: SceneNode): boolean {
  if (!('reactions' in node)) {
    return false;
  }

  for (const reaction of node.reactions) {
    const actions = reaction.actions ?? (reaction.action ? [reaction.action] : []);
    for (const action of actions) {
      if (action.type === 'NODE' && action.destinationId) {
        return true;
      }
    }
  }

  return false;
}

function hasAtLeastTwoScreenLikeChildFrames(node: SceneNode): boolean {
  if (!('children' in node)) {
    return false;
  }

  let count = 0;
  for (const child of node.children) {
    if (child.type === 'FRAME' && isScreenLikeNode(child)) {
      count += 1;
      if (count >= 2) {
        return true;
      }
    }
  }

  return false;
}

function detectFlowCapable(selection: readonly SceneNode[]): boolean {
  if (selection.length >= 2) {
    const screenLikeFrames = selection.filter(
      (node) => node.type === 'FRAME' && isScreenLikeNode(node)
    );
    if (screenLikeFrames.length >= 2) {
      return true;
    }
  }

  const selectedNode = selection[0];
  if (!selectedNode) {
    return false;
  }

  if (hasAtLeastTwoScreenLikeChildFrames(selectedNode)) {
    return true;
  }

  if (selectedNode.type === 'FRAME' && hasPrototypeLinkReaction(selectedNode)) {
    return true;
  }

  return false;
}

function invalidateCache(): void {
  cache = null;
}

function isEmptyFrameSelection(node: SceneNode): boolean {
  return node.type === 'FRAME' && node.children.length === 0;
}

function isSceneNode(node: BaseNode | null): node is SceneNode {
  return Boolean(
    node &&
      node.type !== 'DOCUMENT' &&
      node.type !== 'PAGE' &&
      node.type !== 'SLICE'
  );
}

// In dynamic-page mode, getNodeByIdAsync on an instance-sublayer id ("I…;…")
// can stall indefinitely while Figma loads the subtree; every handler routes
// through this guard so callers fail fast with a useful error instead of the
// bridge's generic 20s timeout.
const NODE_LOOKUP_TIMEOUT_MS = 5000;
async function getNodeByIdGuarded(id: string): Promise<BaseNode | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const hint = id.startsWith('I')
        ? 'Instance sublayers can stall — export_asset handles them automatically, or use instantiate_component for a fresh top-level instance.'
        : 'The node may be on an unloaded page.';
      reject(new Error(`Node lookup for ${id} timed out after ${NODE_LOOKUP_TIMEOUT_MS / 1000}s. ${hint}`));
    }, NODE_LOOKUP_TIMEOUT_MS);
  });
  try {
    return await Promise.race([figma.getNodeByIdAsync(id), timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

// Heavy exportAsync bursts (e.g. parallel screenshots) can wedge the plugin;
// export-class commands run one at a time through this queue.
let exportQueue: Promise<unknown> = Promise.resolve();
function enqueueExport<T>(job: () => Promise<T>): Promise<T> {
  const run = exportQueue.then(job, job);
  exportQueue = run.catch(() => {});
  return run;
}

function hasAnnotationsMixin(node: SceneNode): node is SceneNode & AnnotationsMixin {
  return 'annotations' in node;
}

function buildAnnotationText(message: {
  nodeName: string;
  category: string;
  reason: string;
  suggestion: string;
}): string {
  return [
    `Issue: ${message.reason}`,
    `Action: ${message.suggestion}`
  ].join('\n');
}

function isLayoutContainerNode(
  node: SceneNode
): node is SceneNode &
  ChildrenMixin &
  {
    layoutMode: FrameNode['layoutMode'];
    primaryAxisAlignItems: FrameNode['primaryAxisAlignItems'];
    counterAxisAlignItems: FrameNode['counterAxisAlignItems'];
    itemSpacing: number;
    paddingTop: number;
    paddingRight: number;
    paddingBottom: number;
    paddingLeft: number;
    width: number;
    height: number;
  } {
  return 'children' in node && 'layoutMode' in node;
}

function median(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    const left = sorted[mid - 1] ?? 0;
    const right = sorted[mid] ?? left;
    return (left + right) / 2;
  }
  return sorted[mid] ?? 0;
}

function detectCounterAxisAlignment(
  parent: { width: number; height: number },
  children: readonly SceneNode[],
  axis: 'VERTICAL' | 'HORIZONTAL'
): FrameNode['counterAxisAlignItems'] {
  if (axis === 'VERTICAL') {
    const lefts = children.map((child) => child.x);
    const rights = children.map((child) => child.x + ('width' in child ? child.width : 0));
    const centers = children.map((child) => child.x + ('width' in child ? child.width / 2 : 0));
    const leftSpread = Math.max(...lefts) - Math.min(...lefts);
    const rightSpread = Math.max(...rights) - Math.min(...rights);
    const centerError = Math.max(...centers.map((value) => Math.abs(value - parent.width / 2)));

    if (leftSpread <= 4) {
      return 'MIN';
    }
    if (rightSpread <= 4) {
      return 'MAX';
    }
    if (centerError <= 4) {
      return 'CENTER';
    }
    return 'MIN';
  }

  const tops = children.map((child) => child.y);
  const bottoms = children.map((child) => child.y + ('height' in child ? child.height : 0));
  const centers = children.map((child) => child.y + ('height' in child ? child.height / 2 : 0));
  const topSpread = Math.max(...tops) - Math.min(...tops);
  const bottomSpread = Math.max(...bottoms) - Math.min(...bottoms);
  const centerError = Math.max(...centers.map((value) => Math.abs(value - parent.height / 2)));

  if (topSpread <= 4) {
    return 'MIN';
  }
  if (bottomSpread <= 4) {
    return 'MAX';
  }
  if (centerError <= 4) {
    return 'CENTER';
  }
  return 'MIN';
}

function detectStackAxis(children: readonly SceneNode[]): 'VERTICAL' | 'HORIZONTAL' | null {
  if (children.length < 2) {
    return null;
  }

  const centerXs = children.map((child) => child.x + ('width' in child ? child.width / 2 : 0));
  const centerYs = children.map((child) => child.y + ('height' in child ? child.height / 2 : 0));
  const xSpread = Math.max(...centerXs) - Math.min(...centerXs);
  const ySpread = Math.max(...centerYs) - Math.min(...centerYs);

  const verticalLikely = xSpread <= 12 && ySpread > 12;
  const horizontalLikely = ySpread <= 12 && xSpread > 12;

  if (verticalLikely && !horizontalLikely) {
    return 'VERTICAL';
  }
  if (horizontalLikely && !verticalLikely) {
    return 'HORIZONTAL';
  }
  return null;
}

function canSafelyConvertToAutoLayout(node: SceneNode): boolean {
  if (!isLayoutContainerNode(node)) {
    return false;
  }
  if (node.children.length < 2) {
    return false;
  }
  for (const child of node.children) {
    if (!child.visible) {
      continue;
    }
    if ('rotation' in child && Math.abs(child.rotation) > 0.1) {
      return false;
    }
    if (!('width' in child) || !('height' in child)) {
      return false;
    }
  }
  return true;
}

function applyAutoLayoutFix(node: SceneNode): { ok: boolean; message: string } {
  if (!canSafelyConvertToAutoLayout(node)) {
    return {
      ok: false,
      message: 'Auto Layout fix skipped: container is ambiguous or has unsupported children.'
    };
  }

  const container = node as SceneNode &
    ChildrenMixin &
    {
      layoutMode: FrameNode['layoutMode'];
      primaryAxisAlignItems: FrameNode['primaryAxisAlignItems'];
      counterAxisAlignItems: FrameNode['counterAxisAlignItems'];
      itemSpacing: number;
      paddingTop: number;
      paddingRight: number;
      paddingBottom: number;
      paddingLeft: number;
      width: number;
      height: number;
    };

  const visibleChildren = container.children.filter((child) => child.visible);
  const axis = detectStackAxis(visibleChildren);
  if (!axis) {
    return {
      ok: false,
      message:
        'Auto Layout fix skipped: child alignment is unclear. Use Focus and apply it manually.'
    };
  }

  const sorted = [...visibleChildren].sort((a, b) =>
    axis === 'VERTICAL' ? a.y - b.y || a.x - b.x : a.x - b.x || a.y - b.y
  );
  const gaps: number[] = [];
  for (let index = 0; index < sorted.length - 1; index += 1) {
    const current = sorted[index];
    const next = sorted[index + 1];
    if (!current || !next) {
      continue;
    }
    const currentEnd =
      axis === 'VERTICAL' ? current.y + current.height : current.x + current.width;
    const nextStart = axis === 'VERTICAL' ? next.y : next.x;
    const gap = nextStart - currentEnd;
    if (gap < -0.5) {
      return {
        ok: false,
        message:
          'Auto Layout fix skipped: overlapping children detected. Use manual layout cleanup first.'
      };
    }
    gaps.push(Math.max(0, gap));
  }

  const minX = Math.min(...visibleChildren.map((child) => child.x));
  const minY = Math.min(...visibleChildren.map((child) => child.y));
  const maxRight = Math.max(...visibleChildren.map((child) => child.x + child.width));
  const maxBottom = Math.max(...visibleChildren.map((child) => child.y + child.height));

  container.layoutMode = axis;
  container.primaryAxisAlignItems = 'MIN';
  container.counterAxisAlignItems = detectCounterAxisAlignment(container, visibleChildren, axis);
  container.itemSpacing = Math.max(0, Math.round(median(gaps)));
  container.paddingLeft = Math.max(0, Math.round(minX));
  container.paddingTop = Math.max(0, Math.round(minY));
  container.paddingRight = Math.max(0, Math.round(container.width - maxRight));
  container.paddingBottom = Math.max(0, Math.round(container.height - maxBottom));

  return {
    ok: true,
    message: 'Auto Layout applied with inferred spacing and padding.'
  };
}

async function getOrCreateDesignAgentCategoryId(): Promise<string | undefined> {
  if (!figma.annotations) {
    return undefined;
  }

  if (annotationCategoryId) {
    return annotationCategoryId;
  }

  const categories = await figma.annotations.getAnnotationCategoriesAsync();
  const existing = categories.find(
    (category) => category.label.toLowerCase() === 'designagent'
  );
  if (existing) {
    annotationCategoryId = existing.id;
    return annotationCategoryId;
  }

  const created = await figma.annotations.addAnnotationCategoryAsync({
    label: 'DesignAgent',
    color: 'orange'
  });
  annotationCategoryId = created.id;
  return annotationCategoryId;
}

async function createAnnotationForNode(message: {
  nodeId: string;
  nodeName: string;
  category: string;
  reason: string;
  suggestion: string;
}): Promise<void> {
  try {
    if (!figma.annotations) {
      figma.notify('Annotations are not available in this file/context.');
      return;
    }

    const baseNode = await getNodeByIdGuarded(message.nodeId);
    if (!isSceneNode(baseNode)) {
      figma.notify('Could not add annotation: target node not found.');
      return;
    }
    if (!hasAnnotationsMixin(baseNode)) {
      figma.notify('Could not add annotation: this node does not support annotations.');
      return;
    }

    const categoryId = await getOrCreateDesignAgentCategoryId();
    const nextAnnotation: Annotation = {
      label: buildAnnotationText(message),
      ...(categoryId ? { categoryId } : {})
    };

    baseNode.annotations = [...baseNode.annotations, nextAnnotation];
    figma.currentPage.selection = [baseNode];
    figma.viewport.scrollAndZoomIntoView([baseNode]);
    figma.notify('Annotation added.');
  } catch (error) {
    const messageText =
      error instanceof Error ? error.message : 'Unknown error creating annotation.';
    figma.notify(`Could not add annotation: ${messageText}`);
    postToUI({ type: 'ERROR', message: `Could not add annotation: ${messageText}` });
  }
}

function resolvePrimaryNode(selection: readonly SceneNode[]): SceneNode | null {
  if (selection.length > 0 && selection[0]) {
    return selection[0];
  }
  // Dev Mode: fall back to focusedNode when nothing is explicitly selected.
  const focused = (figma.currentPage as { focusedNode?: SceneNode | null }).focusedNode;
  if (focused && 'visible' in focused) {
    return focused;
  }
  return null;
}

async function computeAndPostAnalysis(): Promise<void> {
  const token = ++activeAnalysisToken;
  try {
    const selection = figma.currentPage.selection;
    const primaryNode = resolvePrimaryNode(selection);

    if (!primaryNode) {
      postToUI({ type: 'ANALYSIS_RESULT', payload: toEmptyAnalysis(activeMode) });
      return;
    }

    if (isEmptyFrameSelection(primaryNode)) {
      postToUI({
        type: 'ANALYSIS_RESULT',
        payload: toEmptyAnalysis(
          activeMode,
          `\"${primaryNode.name}\" is an empty frame. There is nothing to build yet.`
        )
      });
      return;
    }

    const flowCapable = detectFlowCapable(selection.length > 0 ? selection : [primaryNode]);
    const selectionSignature =
      selection.length > 0 ? getSelectionSignature(selection) : `focused:${primaryNode.id}`;

    const reusableCache =
      cache &&
      cache.selectionSignature === selectionSignature &&
      cache.primaryNodeId === primaryNode.id &&
      cache.linkBase === fallbackLinkBase
        ? cache
        : null;

    if (!reusableCache) {
      postToUI({
        type: 'ANALYSIS_STARTED',
        nodeId: primaryNode.id,
        nodeName: primaryNode.name,
        nodeType: primaryNode.type
      });
    }

    const core = reusableCache
      ? reusableCache.core
      : await analyzeNodeCoreAsync(primaryNode, {
          linkBase: fallbackLinkBase
        });

    if (token !== activeAnalysisToken) {
      // A newer analysis run started; discard this stale result.
      return;
    }

    if (!reusableCache) {
      cache = {
        selectionSignature,
        primaryNodeId: primaryNode.id,
        linkBase: fallbackLinkBase,
        core
      };
    }

    const analysis = composeAnalysisPayload(core, activeMode, flowCapable);
    postToUI({ type: 'ANALYSIS_RESULT', payload: analysis });
  } catch (error) {
    if (token !== activeAnalysisToken) {
      return;
    }
    const message = error instanceof Error ? error.message : 'Unknown plugin error';
    postToUI({ type: 'ERROR', message });
  }
}

const MAX_DESIGN_MD_FRAMES = 12;

const DESIGN_MD_EXPORTABLE_TYPES = new Set([
  'FRAME',
  'SECTION',
  'COMPONENT',
  'COMPONENT_SET',
  'INSTANCE',
  'GROUP'
]);

function selectExportableNodes(selection: readonly SceneNode[]): SceneNode[] {
  const matching = selection.filter((node) => DESIGN_MD_EXPORTABLE_TYPES.has(node.type));
  if (matching.length > 0) {
    return matching;
  }
  const primary = resolvePrimaryNode(selection);
  return primary ? [primary] : [];
}

async function collectDesignMd(): Promise<{ markdown: string; frameCount: number }> {
  const selection = figma.currentPage.selection;
  const nodes = selectExportableNodes(selection);
  if (nodes.length === 0) {
    throw new Error('Select at least one frame, section, or component first.');
  }

  const limited = nodes.slice(0, MAX_DESIGN_MD_FRAMES);
  const omittedFrameCount = nodes.length - limited.length;
  const categories = await loadAnnotationCategories();

  const frames: DesignDocFrame[] = [];
  for (const node of limited) {
    const reusable =
      cache && cache.primaryNodeId === node.id && cache.linkBase === fallbackLinkBase
        ? cache.core
        : null;
    const core =
      reusable ??
      (await analyzeNodeCoreAsync(node, {
        linkBase: fallbackLinkBase,
        annotationCategories: categories
      }));
    frames.push({ core });
  }

  const markdown = generateDesignDoc(frames, {
    fileName: figma.root.name || 'Untitled',
    omittedFrameCount
  });

  return { markdown, frameCount: limited.length };
}

async function exportDesignMd(): Promise<void> {
  try {
    const { markdown, frameCount } = await collectDesignMd();
    postToUI({ type: 'DESIGN_MD_RESULT', markdown, filename: 'DESIGN.md', frameCount });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to export DESIGN.md';
    postToUI({ type: 'ERROR', message });
  }
}

// ---- DESIGN.md → Figma (apply tokens) ----

// Resolve a requested family + weight to an installed font style, loading it.
// Falls back to Inter Regular when the family/weight isn't available.
async function resolveAndLoadFont(family: string, weight?: number): Promise<FontName> {
  const fonts = await availableFonts();
  const styles = fonts.filter((f) => f.fontName.family === family).map((f) => f.fontName.style);
  if (styles.length > 0) {
    const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, '');
    const candidates = weight ? WEIGHT_ALIASES[String(weight)] ?? ['Regular'] : ['Regular'];
    const style =
      styles.find((s) => candidates.some((c) => norm(c) === norm(s))) ??
      (styles.includes('Regular') ? 'Regular' : styles[0]);
    if (style) {
      const fontName = { family, style };
      try {
        await figma.loadFontAsync(fontName);
        return fontName;
      } catch {
        // fall through to Inter
      }
    }
  }
  const fallback = { family: 'Inter', style: 'Regular' };
  await figma.loadFontAsync(fallback);
  return fallback;
}

// Apply a DESIGN.md's token frontmatter into the current Figma file: colors and
// spacing/radius become variables in a "DESIGN.md" collection; typography becomes
// text styles. Existing variables/styles of the same name are updated in place.
async function applyDesignMdToFigma(content: string): Promise<void> {
  try {
    const parsed = parseDesignMd(content);
    let colors = 0;
    let numbers = 0;
    let textStyles = 0;

    const hasVars =
      Object.keys(parsed.colors).length +
        Object.keys(parsed.spacing).length +
        Object.keys(parsed.rounded).length >
      0;

    if (hasVars) {
      const collections = await figma.variables.getLocalVariableCollectionsAsync();
      const collection =
        collections.find((c) => c.name === 'DESIGN.md') ??
        figma.variables.createVariableCollection('DESIGN.md');
      const mode = collection.modes[0];
      if (!mode) {
        throw new Error('Variable collection has no mode.');
      }
      const modeId = mode.modeId;

      const existing = new Map<string, Variable>();
      for (const id of collection.variableIds) {
        const v = await figma.variables.getVariableByIdAsync(id);
        if (v) existing.set(v.name, v);
      }
      const upsert = (
        name: string,
        type: 'COLOR' | 'FLOAT',
        value: RGBA | number
      ): void => {
        let variable = existing.get(name);
        if (!variable) {
          variable = figma.variables.createVariable(name, collection, type);
          existing.set(name, variable);
        }
        variable.setValueForMode(modeId, value);
      };

      for (const [name, raw] of Object.entries(parsed.colors)) {
        const parsedColor = parseCssColor(raw);
        if (!parsedColor) continue;
        upsert(`color/${name}`, 'COLOR', {
          r: parsedColor.color.r,
          g: parsedColor.color.g,
          b: parsedColor.color.b,
          a: parsedColor.opacity
        });
        colors += 1;
      }
      for (const [name, value] of Object.entries(parsed.spacing)) {
        upsert(`spacing/${name}`, 'FLOAT', value);
        numbers += 1;
      }
      for (const [name, value] of Object.entries(parsed.rounded)) {
        upsert(`radius/${name}`, 'FLOAT', value);
        numbers += 1;
      }
    }

    if (parsed.typography.length > 0) {
      const styles = await figma.getLocalTextStylesAsync();
      const byName = new Map(styles.map((s) => [s.name, s]));
      for (const token of parsed.typography) {
        const fontName = await resolveAndLoadFont(token.fontFamily ?? 'Inter', token.fontWeight);
        let style = byName.get(token.key);
        if (!style) {
          style = figma.createTextStyle();
          style.name = token.key;
          byName.set(token.key, style);
        }
        style.fontName = fontName;
        if (token.fontSize && token.fontSize > 0) {
          style.fontSize = token.fontSize;
        }
        if (token.lineHeight) {
          const lh = token.lineHeight.trim();
          const n = parseFloat(lh);
          if (Number.isFinite(n)) {
            style.lineHeight = lh.endsWith('px')
              ? { unit: 'PIXELS', value: n }
              : { unit: 'PERCENT', value: n * 100 };
          }
        }
        if (token.letterSpacing) {
          const ls = token.letterSpacing.trim();
          const n = parseFloat(ls);
          if (Number.isFinite(n) && ls.endsWith('px')) {
            style.letterSpacing = { unit: 'PIXELS', value: n };
          } else if (Number.isFinite(n) && ls.endsWith('%')) {
            style.letterSpacing = { unit: 'PERCENT', value: n };
          }
        }
        textStyles += 1;
      }
    }

    postToUI({
      type: 'APPLY_DESIGN_MD_RESULT',
      ok: true,
      result: { colors, numbers, textStyles }
    });
  } catch (error) {
    postToUI({
      type: 'APPLY_DESIGN_MD_RESULT',
      ok: false,
      error: error instanceof Error ? error.message : 'Failed to apply DESIGN.md'
    });
  }
}

// ---- Design → HTML export ----

const HTML_VECTOR_TYPES = new Set([
  'VECTOR',
  'BOOLEAN_OPERATION',
  'STAR',
  'POLYGON',
  'LINE'
]);

async function fullNodeCss(node: SceneNode): Promise<Record<string, string>> {
  if (!('getCSSAsync' in node)) {
    return {};
  }
  try {
    const css = await node.getCSSAsync();
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(css)) {
      if (value) {
        out[key] = value;
      }
    }
    return out;
  } catch {
    return {};
  }
}

async function exportNodeAsset(
  node: SceneNode,
  format: 'SVG' | 'PNG'
): Promise<{ mime: string; dataUrl: string } | null> {
  try {
    const bytes =
      format === 'SVG'
        ? await node.exportAsync({ format: 'SVG' })
        : await node.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: 2 } });
    const mime = format === 'SVG' ? 'image/svg+xml' : 'image/png';
    return { mime, dataUrl: `data:${mime};base64,${figma.base64Encode(bytes)}` };
  } catch {
    return null;
  }
}

function nodeHasImageFill(node: SceneNode): boolean {
  if (!('fills' in node)) {
    return false;
  }
  const fills = (node as GeometryMixin).fills;
  return Array.isArray(fills) && fills.some((paint: Paint) => paint.type === 'IMAGE');
}

async function buildHtmlTree(node: SceneNode, budget: { assets: number }): Promise<HtmlNode> {
  const css = await fullNodeCss(node);

  if (node.type === 'TEXT') {
    return { tag: 'span', css, text: node.characters, children: [] };
  }

  const isVector = HTML_VECTOR_TYPES.has(node.type);
  const isImage = nodeHasImageFill(node);
  if ((isVector || isImage) && budget.assets > 0) {
    budget.assets -= 1;
    const asset = await exportNodeAsset(node, isVector ? 'SVG' : 'PNG');
    if (asset) {
      return { tag: 'img', css, asset, children: [] };
    }
  }

  const children: HtmlNode[] = [];
  if ('children' in node) {
    for (const child of node.children) {
      if (child.visible !== false) {
        children.push(await buildHtmlTree(child, budget));
      }
    }
  }
  return { tag: 'div', css, children };
}

async function exportHtml(): Promise<void> {
  try {
    const node = resolvePrimaryNode(figma.currentPage.selection);
    if (!node) {
      throw new Error('Select a frame, component, or section to export HTML.');
    }
    const tree = await buildHtmlTree(node, { assets: 24 });
    const html = generateHtml(tree, { title: node.name || 'Design' });
    postToUI({ type: 'HTML_RESULT', html, filename: `${node.name || 'design'}.html` });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to export HTML';
    postToUI({ type: 'ERROR', message });
  }
}

// ---- HTML → Design: build Figma nodes from a rendered HTML tree (from the UI) ----

// Apply per-character style runs (I4) to an already-populated text node. Each run
// is best-effort: a missing weight or bad range keeps the base style, never throws.
async function applyRuns(text: TextNode, runs: TextRun[]): Promise<void> {
  const len = text.characters.length;
  for (const run of runs) {
    const start = Math.max(0, Math.min(Math.floor(run.start), len));
    const end = Math.max(start, Math.min(Math.floor(run.end), len));
    if (end <= start) continue;
    if (run.fontWeight !== undefined) {
      try {
        const fontName = await resolveWeightFontName(text, run.fontWeight);
        text.setRangeFontName(start, end, fontName);
      } catch {
        // keep the base weight for this range
      }
    }
    if (run.color) {
      const paint = cssSolidPaint(run.color);
      if (paint) {
        try {
          text.setRangeFills(start, end, [bindSolid(paint)]);
        } catch {
          // keep the base fill for this range
        }
      }
    }
  }
}

async function buildDesignNode(
  node: DesignTreeNode,
  parent: BaseNode & ChildrenMixin
): Promise<SceneNode> {
  if (node.kind === 'text') {
    const text = figma.createText();
    parent.appendChild(text);
    await loadFontForNewText(text);
    text.characters = node.text ?? '';
    if (node.fontSize && node.fontSize > 0) {
      text.fontSize = node.fontSize;
    }
    if (node.fontWeight) {
      try {
        await applyTextWeight(text, node.fontWeight);
      } catch {
        // keep the default weight if the family lacks it
      }
    }
    const fill = cssSolidPaint(node.textColor);
    if (fill) {
      text.fills = [bindSolid(fill)];
      await applyFillStyle(text);
    }
    if (node.letterSpacing) {
      text.letterSpacing = { value: node.letterSpacing, unit: 'PIXELS' };
    }
    if (node.lineHeight && node.lineHeight > 0) {
      text.lineHeight = { value: node.lineHeight, unit: 'PIXELS' };
    }
    if (node.textWrap) {
      try {
        text.textWrapStyle = node.textWrap;
      } catch {
        // older Figma runtime without textWrapStyle
      }
    }
    if (node.fontVariation) {
      await applyFontVariation(text, node.fontVariation).catch(() => {});
    }
    const align = normalizeTextAlign(node.textAlign);
    if (align) {
      text.textAlignHorizontal = align;
    }
    // Single-line text hugs its content (no re-wrapping in the fallback font);
    // wrapped text keeps its width and grows in height.
    if (node.multiline) {
      text.textAutoResize = 'HEIGHT';
      try {
        text.resize(Math.max(1, node.width), Math.max(1, node.height));
      } catch {
        // ignore
      }
    } else {
      text.textAutoResize = 'WIDTH_AND_HEIGHT';
    }
    if (node.runs && node.runs.length > 0) {
      await applyRuns(text, node.runs);
    }
    // Last: applying a text style after every other text prop keeps it attached.
    await applyTextStyle(text, node.lineHeight && node.lineHeight > 0 ? node.lineHeight : undefined);
    text.x = node.x;
    text.y = node.y;
    return text;
  }

  if (node.kind === 'svg' && node.svg) {
    let svgNode: FrameNode;
    try {
      svgNode = figma.createNodeFromSvg(node.svg);
    } catch {
      const fallback = figma.createFrame();
      parent.appendChild(fallback);
      fallback.resize(Math.max(1, node.width), Math.max(1, node.height));
      fallback.fills = [];
      fallback.x = node.x;
      fallback.y = node.y;
      return fallback;
    }
    parent.appendChild(svgNode);
    try {
      svgNode.resize(Math.max(1, node.width), Math.max(1, node.height));
    } catch {
      // some svg nodes resist resize
    }
    svgNode.x = node.x;
    svgNode.y = node.y;
    return svgNode;
  }

  if (node.kind === 'image' && node.dataUrl) {
    const rect = figma.createRectangle();
    parent.appendChild(rect);
    rect.resize(Math.max(1, node.width), Math.max(1, node.height));
    rect.x = node.x;
    rect.y = node.y;
    if (node.cornerRadius) {
      rect.cornerRadius = node.cornerRadius;
    }
    try {
      const base64 = node.dataUrl.replace(/^data:[^;]+;base64,/, '');
      const image = figma.createImage(figma.base64Decode(base64));
      rect.fills = [{ type: 'IMAGE', scaleMode: 'FILL', imageHash: image.hash }];
    } catch {
      rect.fills = [];
    }
    return rect;
  }

  return buildFrameNode(node, parent);
}

// Resolve a frame's paint: a real gradient when possible, else a flattened gradient
// color (never white), else the solid background color.
// Resolve a frame's paint(s). CSS paints background-image OVER background-color, so a
// visible solid base sits beneath the gradient. Falls back: flatten (never white) → solid → [].
function resolveFrameFill(node: DesignTreeNode): Paint[] {
  const literal = cssSolidPaint(node.fill); // visible background-color, if any (else null)
  const base = literal ? bindSolid(literal) : null;
  if (node.gradient) {
    // CSS lists background layers top-first; Figma paints the last fill on top.
    const layers = splitTopLevelCommas(node.gradient).filter((l) => /gradient\(/i.test(l));
    const paints = layers.map(cssGradientPaint).filter((g): g is GradientPaint => g !== null);
    if (paints.length > 0) {
      if (paints.length < layers.length) {
        console.warn('html_to_design: some gradient layers dropped (unsupported):', node.gradient);
      }
      paints.reverse();
      return base ? [base, ...paints] : paints;
    }
    const flatLiteral = cssSolidPaint(firstGradientStopColor(node.gradient));
    const flat = flatLiteral ? bindSolid(flatLiteral) : null;
    if (flat) {
      console.warn('html_to_design: gradient flattened (unsupported/unparseable):', node.gradient);
      return base ? [base, flat] : [flat];
    }
    console.warn('html_to_design: gradient could not be parsed or flattened:', node.gradient);
  }
  return base ? [base] : [];
}

// Create a frame node + its own visual/layout props, WITHOUT children. Sync.
function buildFrameShell(
  node: DesignTreeNode,
  parent: BaseNode & ChildrenMixin
): FrameNode {
  const frame = figma.createFrame();
  parent.appendChild(frame);
  if (node.name) {
    frame.name = node.name;
  }
  frame.clipsContent = false;
  frame.fills = resolveFrameFill(node);
  if (node.bgImage) {
    try {
      const image = figma.createImage(figma.base64Decode(node.bgImage.replace(/^data:[^;]+;base64,/, '')));
      const mode = node.bgImageMode ?? 'FILL';
      const paint: ImagePaint =
        mode === 'TILE'
          ? { type: 'IMAGE', scaleMode: 'TILE', imageHash: image.hash, scalingFactor: 1 }
          : { type: 'IMAGE', scaleMode: mode, imageHash: image.hash };
      frame.fills = [...frame.fills, paint];
      frame.clipsContent = true; // a background never paints outside its box
    } catch {
      // undecodable image: keep the color fill
    }
  }
  const stroke = cssSolidPaint(node.stroke);
  if (stroke) {
    frame.strokes = [bindSolid(stroke)];
    if (node.strokeWidth && node.strokeWidth > 0) {
      frame.strokeWeight = node.strokeWidth;
    }
  }
  if (node.cornerRadius && node.cornerRadius > 0) {
    frame.cornerRadius = node.cornerRadius;
  }
  if (typeof node.opacity === 'number' && node.opacity < 1) {
    frame.opacity = node.opacity;
  }
  const effects: Effect[] = [];
  if (node.shadow) {
    const shadowColor = parseCssColor(node.shadow.color);
    if (shadowColor) {
      effects.push(
        {
          type: 'DROP_SHADOW',
          color: {
            r: shadowColor.color.r,
            g: shadowColor.color.g,
            b: shadowColor.color.b,
            a: shadowColor.opacity
          },
          offset: { x: node.shadow.x, y: node.shadow.y },
          radius: node.shadow.blur,
          spread: node.shadow.spread,
          visible: true,
          blendMode: 'NORMAL'
        }
      );
    }
  }
  if (node.backdropBlur && node.backdropBlur > 0) {
    effects.push({ type: 'BACKGROUND_BLUR', blurType: 'NORMAL', radius: node.backdropBlur, visible: true });
  }
  if (effects.length > 0) {
    frame.effects = effects;
  }
  let resizeW = node.width;
  let resizeH = node.height;
  if (node.layout === 'GRID') {
    frame.paddingTop = node.paddingTop ?? 0;
    frame.paddingRight = node.paddingRight ?? 0;
    frame.paddingBottom = node.paddingBottom ?? 0;
    frame.paddingLeft = node.paddingLeft ?? 0;
    const manualRows = node.gridManual ? node.gridRowSizes?.length ?? 0 : 0;
    applyGridLayout(frame, {
      columns: node.gridColumns ?? 1,
      rows: manualRows > 0 ? manualRows : undefined,
      columnGap: node.gridColumnGap,
      rowGap: node.gridRowGap
    });
    if (manualRows > 0) {
      // Children carry explicit cells (spans / grid-area): rows are fixed up front and
      // positioning stays MANUAL, which setGridChildPosition requires.
      applyGridTrackSizes(frame, 'gridRowSizes', node.gridRowSizes);
    } else {
      try {
        // Rows are created as children flow in, row-major — matches CSS grid auto-placement.
        frame.gridAutoTracks = 'ROWS';
        frame.gridItemsPositioning = 'ROW_AUTO_FLOW';
      } catch {
        // older Figma runtime: children still land in the fixed grid, just without auto rows
      }
    }
    applyGridTrackSizes(frame, 'gridColumnSizes', node.gridColumnSizes);
    applyMinMax(frame, node);
  } else if (node.layout) {
    frame.layoutMode = node.layout;
    frame.itemSpacing = node.itemSpacing ?? 0;
    frame.paddingTop = node.paddingTop ?? 0;
    frame.paddingRight = node.paddingRight ?? 0;
    frame.paddingBottom = node.paddingBottom ?? 0;
    frame.paddingLeft = node.paddingLeft ?? 0;
    frame.primaryAxisAlignItems = node.primaryAxisAlign ?? 'MIN';
    frame.counterAxisAlignItems = node.counterAxisAlign ?? 'MIN';
    // flex-wrap: keep the measured main size so children break onto the same lines.
    let wrapped = false;
    if (node.wrap) {
      try {
        frame.layoutWrap = 'WRAP';
        wrapped = true;
        frame.counterAxisSpacing = node.counterAxisSpacing ?? 0;
        if (node.counterAxisAlignContent === 'SPACE_BETWEEN') {
          frame.counterAxisAlignContent = 'SPACE_BETWEEN';
        }
      } catch {
        // vertical wrap needs a recent Figma build; without it the frame stays a single line
        wrapped = frame.layoutWrap === 'WRAP';
      }
    }

    const horizontal = node.layout === 'HORIZONTAL';
    const kids = node.children ?? [];
    const flowKids = kids.filter((c) => !c.absolute);
    const gaps = Math.max(0, flowKids.length - 1) * (node.itemSpacing ?? 0);
    const padMain = horizontal
      ? (node.paddingLeft ?? 0) + (node.paddingRight ?? 0)
      : (node.paddingTop ?? 0) + (node.paddingBottom ?? 0);
    // Main-axis size needed to hold the in-flow, non-grow children.
    const contentMain =
      flowKids.reduce((s, c) => s + (c.grow ? 0 : horizontal ? c.width : c.height), 0) + gaps + padMain;
    const measuredMain = horizontal ? node.width : node.height;

    // Hug ONLY a genuinely content-packed row (children fill the measured size).
    // Stay FIXED when children must distribute into a width (grow / SPACE_BETWEEN)
    // or when there is slack (a full-width row whose content doesn't fill it) — that
    // keeps full-width rows full-width. The clamp then prevents any exact-fit drop.
    const mustFill = kids.some((c) => c.grow) || (node.primaryAxisAlign ?? '').startsWith('SPACE_');
    const contentFills = contentMain >= measuredMain - 1;
    const hug = !wrapped && !mustFill && contentFills;
    frame.primaryAxisSizingMode = hug ? 'AUTO' : 'FIXED';
    frame.counterAxisSizingMode = 'FIXED';
    applyMinMax(frame, node);
    if (!hug && !wrapped) {
      // Clamp: grow the frame to fit its in-flow children rather than dropping one
      // (no-op when the measured size already fits, e.g. a full-width row with slack).
      if (horizontal) {
        resizeW = Math.max(resizeW, contentMain);
      } else {
        resizeH = Math.max(resizeH, contentMain);
      }
    }
  } else {
    frame.layoutMode = 'NONE';
  }
  frame.resize(Math.max(1, resizeW), Math.max(1, resizeH));
  frame.x = node.x;
  frame.y = node.y;
  return frame;
}

// Build and append a frame's children (recurses into buildDesignNode per child).
async function appendDesignChildren(frame: FrameNode, node: DesignTreeNode): Promise<void> {
  await appendDesignChildrenInner(frame, node);
  if (node.layout === 'GRID') {
    // Auto-added grid rows grow the frame past the measured box; snap it back so the
    // FLEX rows distribute inside the CSS-measured height.
    frame.resize(Math.max(1, node.width), Math.max(1, node.height));
  }
}

async function appendDesignChildrenInner(frame: FrameNode, node: DesignTreeNode): Promise<void> {
  for (const child of node.children ?? []) {
    const created = await buildDesignNode(child, frame);
    if (!node.layout) {
      continue;
    }
    if (child.absolute && 'layoutPositioning' in created) {
      (created as SceneNode & { layoutPositioning: 'ABSOLUTE' }).layoutPositioning = 'ABSOLUTE';
      (created as SceneNode & LayoutMixin).x = child.x;
      (created as SceneNode & LayoutMixin).y = child.y;
      continue;
    }
    if (node.layout === 'GRID' && node.gridManual && child.gridRow != null && child.gridColumn != null) {
      // Position first, then span: the span must grow into cells that are still free.
      try {
        const cell = created as SceneNode & GridChildrenMixin;
        cell.setGridChildPosition(child.gridRow, child.gridColumn);
        if ((child.gridColumnSpan ?? 1) > 1) cell.gridColumnSpan = child.gridColumnSpan ?? 1;
        if ((child.gridRowSpan ?? 1) > 1) cell.gridRowSpan = child.gridRowSpan ?? 1;
      } catch (error) {
        console.warn('html_to_design: could not place grid child', child.name ?? child.kind, error);
      }
    }
    applyMinMax(created, child);
    if (child.grow && 'layoutGrow' in created) {
      (created as SceneNode & { layoutGrow: number }).layoutGrow = 1;
    }
    if (child.stretch && 'layoutAlign' in created) {
      (created as SceneNode & { layoutAlign: 'STRETCH' }).layoutAlign = 'STRETCH';
    }
  }
}

// Full frame build (shell + children) — used for nested frames.
async function buildFrameNode(
  node: DesignTreeNode,
  parent: BaseNode & ChildrenMixin
): Promise<SceneNode> {
  const frame = buildFrameShell(node, parent);
  await applyFillStyle(frame);
  await appendDesignChildren(frame, node);
  return frame;
}

// Tidy default placement: drop a new top-level node to the right of the
// rightmost existing node, aligned to the topmost — so generated frames line up
// in a row instead of stacking at the origin and overlapping prior work.
const CANVAS_GUTTER = 80;

function nextCanvasPosition(
  container: BaseNode & ChildrenMixin,
  excludeId?: string
): { x: number; y: number } {
  let maxRight = -Infinity;
  let minTop = Infinity;
  for (const child of container.children) {
    if (child.id === excludeId || isCursorLayer(child) || !('x' in child) || !('width' in child)) continue;
    const node = child as SceneNode & LayoutMixin;
    maxRight = Math.max(maxRight, node.x + node.width);
    minTop = Math.min(minTop, node.y);
  }
  if (maxRight === -Infinity) return { x: 0, y: 0 };
  return { x: Math.round(maxRight + CANVAS_GUTTER), y: Math.round(minTop) };
}

// Honor an explicit x/y from the caller; otherwise auto-place tidily.
// Only pages and sections are free canvases; inside a frame the parent's layout rules.
function isCanvas(parent: BaseNode): boolean {
  return parent.type === 'PAGE' || parent.type === 'SECTION';
}

function placeOnPage(
  node: SceneNode & LayoutMixin,
  x: unknown,
  y: unknown,
  container: BaseNode & ChildrenMixin = figma.currentPage
): void {
  if (x == null && y == null) {
    const pos = nextCanvasPosition(container, node.id);
    node.x = pos.x;
    node.y = pos.y;
  } else {
    node.x = toNumber(x, 0);
    node.y = toNumber(y, 0);
  }
}

async function createDesignTree(message: {
  id: string;
  tree: DesignTreeNode;
  x?: number;
  y?: number;
  parentId?: string;
  replaceId?: string;
  useDesignSystem?: boolean;
}): Promise<void> {
  // Paints overlap (html_to_design answers before painting, and url captures send one render
  // per width), so the lookup lives while any design-system render is still painting.
  const usesDs = message.useDesignSystem !== false;
  const release = beginPluginWrite();
  designTreeReleases.set(message.id, release);
  if (usesDs) {
    dsRenders += 1;
    if (!dsLookup) dsLookup = await buildDsLookup().catch(() => null);
  }
  try {
    await createDesignTreeInner(message);
  } finally {
    release();
    designTreeReleases.delete(message.id);
    markClaudeTouched(message.replaceId, message.parentId);
    if (usesDs) {
      dsRenders -= 1;
      if (dsRenders === 0) dsLookup = null;
    }
  }
}

// html_to_design answers before its children are painted; take_screenshot awaits these
// so a caller never captures a half-painted frame.
const pendingPaints = new Map<string, Promise<void>>();

// Resolves true once the paint is done (or there was none), false if it gave up waiting.
async function awaitPaint(nodeId: string | undefined, maxMs = 110000): Promise<boolean> {
  const waits = nodeId ? [pendingPaints.get(nodeId)] : Array.from(pendingPaints.values());
  if (!waits.some(Boolean)) return true;
  return Promise.race([
    Promise.all(waits).then(() => true),
    new Promise<boolean>((r) => setTimeout(() => r(false), maxMs))
  ]);
}

async function createDesignTreeInner(message: {
  id: string;
  tree: DesignTreeNode;
  x?: number;
  y?: number;
  parentId?: string;
  replaceId?: string;
}): Promise<void> {
  try {
    // If replacing a prior/orphan node, render into its slot (same parent + position).
    let replaceSlot: { x: number; y: number } | null = null;
    let replaceParent: (BaseNode & ChildrenMixin) | null = null;
    let replaceIndex = -1;
    if (message.replaceId) {
      const old = await getNodeByIdGuarded(message.replaceId);
      if (isSceneNode(old) && old.parent) {
        replaceParent = old.parent as BaseNode & ChildrenMixin;
        replaceIndex = replaceParent.children.indexOf(old);
        replaceSlot = {
          x: 'x' in old ? (old as SceneNode & LayoutMixin).x : 0,
          y: 'y' in old ? (old as SceneNode & LayoutMixin).y : 0
        };
        old.remove();
      } else {
        console.warn('html_to_design: replaceId not found; rendering fresh:', message.replaceId);
      }
    }
    const parent = replaceParent ?? (await resolveParentContainer(message.parentId));
    const tree = message.tree;

    if (tree.kind === 'frame') {
      // Create the root frame shell first so its id is available immediately.
      const frame = buildFrameShell(tree, parent);
      await applyFillStyle(frame);
      if (replaceSlot) {
        frame.x = replaceSlot.x;
        frame.y = replaceSlot.y;
        if (replaceIndex >= 0 && replaceIndex < parent.children.length) {
          parent.insertChild(replaceIndex, frame);
        }
      } else if (isCanvas(parent)) {
        placeOnPage(frame, message.x, message.y, parent);
      }
      figma.currentPage.selection = [frame];
      figma.viewport.scrollAndZoomIntoView([frame]);
      // Respond NOW — the caller gets a usable id even if painting is slow.
      postToUI({
        type: 'DESIGN_TREE_RESULT',
        id: message.id,
        ok: true,
        result: { id: frame.id, name: frame.name, rendering: true }
      });
      void moveCursorTo(frame.id);
      // Paint children in the background; a failure here leaves a partial but
      // targetable frame (the caller already has its id) — surface via console.
      const t0 = Date.now();
      const paint = appendDesignChildren(frame, tree).catch((error) => {
        console.error(
          'html_to_design: background paint failed:',
          error instanceof Error ? error.message : String(error)
        );
      });
      pendingPaints.set(frame.id, paint);
      markClaudeTouched(message.replaceId, message.parentId, frame.id);
      // From here on the paint only touches this frame's subtree, which the hand-edit log
      // skips by ancestry, so the designer's edits elsewhere count again.
      designTreeReleases.get(message.id)?.();
      const done = (): void => {
        pendingPaints.delete(frame.id);
        recentPaints.set(frame.id, Date.now() + CLAUDE_TOUCH_MS);
        console.log(`html_to_design: painted ${frame.name} in ${Date.now() - t0}ms`);
      };
      paint.then(done, done);
      await paint;
      return;
    }

    // Non-frame root (rare): nothing to defer — build fully, then respond.
    const root = await buildDesignNode(tree, parent);
    if (replaceSlot && 'x' in root) {
      (root as SceneNode & LayoutMixin).x = replaceSlot.x;
      (root as SceneNode & LayoutMixin).y = replaceSlot.y;
      if (replaceIndex >= 0 && replaceIndex < parent.children.length) {
        parent.insertChild(replaceIndex, root);
      }
    } else if (isCanvas(parent) && 'x' in root) {
      placeOnPage(root as SceneNode & LayoutMixin, message.x, message.y, parent);
    }
    figma.currentPage.selection = [root];
    figma.viewport.scrollAndZoomIntoView([root]);
    postToUI({
      type: 'DESIGN_TREE_RESULT',
      id: message.id,
      ok: true,
      result: { id: root.id, name: root.name }
    });
  } catch (error) {
    postToUI({
      type: 'DESIGN_TREE_RESULT',
      id: message.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    });
  }
}

// ---- Claude Code bridge: execute DesignAgent actions requested over the MCP/WS bridge ----

async function analyzePrimaryForBridge(): Promise<AnalysisCore> {
  const primary = resolvePrimaryNode(figma.currentPage.selection);
  if (!primary) {
    throw new Error('Nothing selected in Figma. Select a frame, component, or section first.');
  }
  if (cache && cache.primaryNodeId === primary.id && cache.linkBase === fallbackLinkBase) {
    return cache.core;
  }
  return analyzeNodeCoreAsync(primary, { linkBase: fallbackLinkBase });
}

function toNumber(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function parseHexColor(input: unknown): { color: RGB; opacity: number } {
  const raw = String(input ?? '').trim().replace(/^#/, '');
  const hex = /^[0-9a-fA-F]{3}$/.test(raw)
    ? raw.split('').map((c) => c + c).join('')
    : raw;
  if (!/^[0-9a-fA-F]{6}$/.test(hex) && !/^[0-9a-fA-F]{8}$/.test(hex)) {
    throw new Error(`Invalid color "${String(input)}". Use a hex value like #3366ff.`);
  }
  return {
    color: {
      r: parseInt(hex.slice(0, 2), 16) / 255,
      g: parseInt(hex.slice(2, 4), 16) / 255,
      b: parseInt(hex.slice(4, 6), 16) / 255
    },
    opacity: hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1
  };
}

function solidPaint(input: unknown): SolidPaint {
  const { color, opacity } = parseHexColor(input);
  return { type: 'SOLID', color, opacity };
}

// Parse a CSS color string (rgb/rgba/hex) into a Figma RGB + opacity.
function parseCssColor(input: unknown): { color: RGB; opacity: number } | null {
  const value = String(input ?? '').trim();
  if (!value || value === 'transparent' || value === 'none') {
    return null;
  }
  const rgb = /^rgba?\(([^)]+)\)$/i.exec(value);
  if (rgb && rgb[1]) {
    const parts = rgb[1].split(',').map((p) => p.trim());
    const r = Number(parts[0]) / 255;
    const g = Number(parts[1]) / 255;
    const b = Number(parts[2]) / 255;
    const a = parts[3] != null ? Number(parts[3]) : 1;
    if ([r, g, b].some((n) => Number.isNaN(n))) {
      return null;
    }
    return { color: { r, g, b }, opacity: Number.isNaN(a) ? 1 : a };
  }
  if (value.startsWith('#')) {
    try {
      return parseHexColor(value);
    } catch {
      return null;
    }
  }
  return null;
}

// ---- Design-system binding for html_to_design ----
// Built once per render from the file's LOCAL color variables, paint styles and text
// styles; exact matches only, so a render is never worse than the literal values.
// ponytail: exact hex/font match. Nearest-color matching is the upgrade if people ask.
interface DsLookup {
  colors: Map<string, Variable>;
  paints: Map<string, PaintStyle>;
  texts: Map<string, TextStyle>;
}
// Shared by overlapping renders; a useDesignSystem:false render that overlaps one that binds
// will bind too (ponytail: per-render lookups if that ever matters).
let dsLookup: DsLookup | null = null;
let dsRenders = 0;

function isSolidRgba(value: unknown): value is RGBA {
  return !!value && typeof value === 'object' && 'r' in value && 'g' in value && 'b' in value;
}

async function buildDsLookup(): Promise<DsLookup> {
  const LIMIT = 2000;
  const [variables, collections, paintStyles, textStyles] = await Promise.all([
    figma.variables.getLocalVariablesAsync('COLOR'),
    figma.variables.getLocalVariableCollectionsAsync(),
    figma.getLocalPaintStylesAsync(),
    figma.getLocalTextStylesAsync()
  ]);
  const defaultMode = new Map(collections.map((c) => [c.id, c.defaultModeId]));
  const colors = new Map<string, Variable>();
  for (const v of variables.slice(0, LIMIT)) {
    const modeId = defaultMode.get(v.variableCollectionId);
    let value: VariableValue | undefined = modeId ? v.valuesByMode[modeId] : undefined;
    if (value && typeof value === 'object' && 'type' in value && value.type === 'VARIABLE_ALIAS') {
      // one alias hop (semantic → primitive); deeper chains stay unbound
      const aliased = await figma.variables.getVariableByIdAsync(value.id).catch(() => null);
      const aliasMode = aliased ? defaultMode.get(aliased.variableCollectionId) : undefined;
      value = aliased && aliasMode ? aliased.valuesByMode[aliasMode] : undefined;
    }
    if (isSolidRgba(value) && (!('a' in value) || value.a === 1)) {
      const hex = solidHex(value);
      if (!colors.has(hex)) colors.set(hex, v);
    }
  }
  const paints = new Map<string, PaintStyle>();
  for (const s of paintStyles.slice(0, LIMIT)) {
    const p = s.paints[0];
    if (s.paints.length === 1 && p && p.type === 'SOLID' && (p.opacity ?? 1) === 1) {
      const hex = solidHex(p.color);
      if (!paints.has(hex)) paints.set(hex, s);
    }
  }
  const texts = new Map<string, TextStyle>();
  for (const s of textStyles.slice(0, LIMIT)) {
    const key = `${s.fontName.family}|${s.fontName.style}|${s.fontSize}`;
    if (!texts.has(key)) texts.set(key, s);
  }
  return { colors, paints, texts };
}

// Solid paint → the same paint bound to the matching color variable (or unchanged).
function bindSolid(paint: SolidPaint): SolidPaint {
  if (!dsLookup || (paint.opacity ?? 1) !== 1) return paint;
  const variable = dsLookup.colors.get(solidHex(paint.color));
  if (!variable) return paint;
  try {
    return figma.variables.setBoundVariableForPaint(paint, 'color', variable);
  } catch {
    return paint;
  }
}

// Paint-style fallback for a single literal solid fill that matched no variable.
async function applyFillStyle(node: SceneNode & MinimalFillsMixin): Promise<void> {
  if (!dsLookup || node.fills === figma.mixed || node.fills.length !== 1) return;
  const paint = node.fills[0];
  if (!paint || paint.type !== 'SOLID' || (paint.opacity ?? 1) !== 1 || paint.boundVariables?.color) return;
  const style = dsLookup.paints.get(solidHex(paint.color));
  if (!style) return;
  try {
    await node.setFillStyleIdAsync(style.id);
  } catch {
    // keep the literal fill
  }
}

// Text style: family + style + size must match; a px line-height must match too, or the
// style would re-wrap the measured text.
async function applyTextStyle(text: TextNode, lineHeightPx: number | undefined): Promise<void> {
  if (!dsLookup || text.fontName === figma.mixed || text.fontSize === figma.mixed) return;
  const style = dsLookup.texts.get(`${text.fontName.family}|${text.fontName.style}|${text.fontSize}`);
  if (!style) return;
  const lh = style.lineHeight;
  const lhOk =
    lh.unit === 'AUTO'
      ? !lineHeightPx
      : lh.unit === 'PIXELS' && lineHeightPx !== undefined && Math.abs(lh.value - lineHeightPx) < 0.6;
  if (!lhOk) return;
  try {
    await text.setTextStyleIdAsync(style.id);
  } catch {
    // keep literal text props
  }
}

function cssSolidPaint(input: unknown): SolidPaint | null {
  const parsed = parseCssColor(input);
  return parsed ? { type: 'SOLID', color: parsed.color, opacity: parsed.opacity } : null;
}

// CSS linear-gradient angle (0deg = up, clockwise) → Figma gradientTransform.
// Figma's default gradient runs along local +x (left→right), which equals CSS 90deg,
// so we rotate by (angle - 90) about the box center (0.5, 0.5). Verified against
// 0/90/135/180deg. Screen y is down, so [[cos,sin],[-sin,cos]] rotates clockwise.
function linearGradientTransform(angleDeg: number): Transform {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return [
    [cos, sin, 0.5 - 0.5 * cos - 0.5 * sin],
    [-sin, cos, 0.5 + 0.5 * sin - 0.5 * cos]
  ];
}

// "to top|right|bottom|left|<corner>" → CSS angle in degrees.
function sideToAngle(side: string): number {
  const s = side.replace(/^to\s+/, '').trim().toLowerCase();
  const set = new Set(s.split(/\s+/));
  if (set.has('top') && set.has('right')) return 45;
  if (set.has('bottom') && set.has('right')) return 135;
  if (set.has('bottom') && set.has('left')) return 225;
  if (set.has('top') && set.has('left')) return 315;
  if (set.has('top')) return 0;
  if (set.has('right')) return 90;
  if (set.has('bottom')) return 180;
  if (set.has('left')) return 270;
  return 180; // default: to bottom
}

// Split a gradient's argument list on top-level commas (ignoring commas inside rgb()/rgba()).
function splitTopLevelCommas(input: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of input) {
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// Parse "color [pos%]" stop segments into Figma ColorStops (positions evenly spread when absent).
function parseGradientStops(segments: string[]): ColorStop[] {
  const parsed = segments.map((seg) => {
    const m = /\s+(-?[\d.]+)%\s*$/.exec(seg);
    const pos = m ? Number(m[1]) / 100 : null;
    const colorStr = seg.replace(/(\s+-?[\d.]+%)+\s*$/, '').trim();
    const c = parseCssColor(colorStr);
    return c ? { pos, color: { r: c.color.r, g: c.color.g, b: c.color.b, a: c.opacity } } : null;
  });
  const valid = parsed.filter((s): s is { pos: number | null; color: RGBA } => s !== null);
  if (valid.length === 0) return [];
  return valid.map((s, i) => ({
    position: s.pos ?? (valid.length === 1 ? 0 : i / (valid.length - 1)),
    color: s.color
  }));
}

// Parse one CSS linear-/radial-gradient layer into a Figma gradient paint. Returns null
// for conic/repeating/unparseable (caller flattens or drops the layer).
function cssGradientPaint(input: string): GradientPaint | null {
  const radial = /^\s*radial-gradient\(([\s\S]*)\)\s*$/i.exec(input.trim());
  if (radial && radial[1]) return cssRadialGradientPaint(radial[1]);
  const m = /^\s*linear-gradient\(([\s\S]*)\)\s*$/i.exec(input.trim());
  if (!m || !m[1]) return null;
  const parts = splitTopLevelCommas(m[1]);
  if (parts.length < 2) return null;
  let angle = 180; // default: to bottom
  let stopParts = parts;
  const first = parts[0]!;
  const degMatch = /^\s*(-?[\d.]+)\s*deg\s*$/i.exec(first);
  if (/^to\s+/i.test(first)) {
    angle = sideToAngle(first);
    stopParts = parts.slice(1);
  } else if (degMatch) {
    angle = Number(degMatch[1]);
    stopParts = parts.slice(1);
  }
  const stops = parseGradientStops(stopParts);
  if (stops.length < 2) return null;
  return { type: 'GRADIENT_LINEAR', gradientTransform: linearGradientTransform(angle), gradientStops: stops };
}

// radial-gradient([shape size] [at x y], stops) → GRADIENT_RADIAL centred at x/y.
// ponytail: uniform radius 0.5 (box edge); ellipse axes and farthest-corner sizing are
// not modelled — add a non-uniform transform if a render visibly needs it.
function cssRadialGradientPaint(body: string): GradientPaint | null {
  const parts = splitTopLevelCommas(body);
  let stopParts = parts;
  let cx = 0.5;
  let cy = 0.5;
  const first = parts[0] ?? '';
  const isPrelude = /^(circle|ellipse|closest-|farthest-|at\s)/i.test(first) && !parseCssColor(first);
  if (isPrelude) {
    stopParts = parts.slice(1);
    const at = /\bat\s+([^\s]+)(?:\s+([^\s]+))?/i.exec(first);
    if (at) {
      cx = cssPositionToUnit(at[1] ?? '', 'x');
      cy = cssPositionToUnit(at[2] ?? at[1] ?? '', 'y');
    }
  }
  const stops = parseGradientStops(stopParts);
  if (stops.length < 2) return null;
  const s = 1; // 0.5 / radius(0.5)
  return {
    type: 'GRADIENT_RADIAL',
    gradientTransform: [
      [s, 0, 0.5 - s * cx],
      [0, s, 0.5 - s * cy]
    ],
    gradientStops: stops
  };
}

// "50%" | "left" | "center" | "bottom" → 0–1 along the given axis (px values → 0.5).
function cssPositionToUnit(token: string, axis: 'x' | 'y'): number {
  const t = token.trim().toLowerCase();
  const pct = /^(-?[\d.]+)%$/.exec(t);
  if (pct) return Math.max(0, Math.min(1, Number(pct[1]) / 100));
  if (t === 'center') return 0.5;
  if (axis === 'x') return t === 'left' ? 0 : t === 'right' ? 1 : 0.5;
  return t === 'top' ? 0 : t === 'bottom' ? 1 : 0.5;
}

// First parseable color in any gradient string — for the flatten fallback (radial/conic/etc.).
function firstGradientStopColor(input: string): string | null {
  const m = /gradient\(([\s\S]*)\)\s*$/i.exec(input.trim());
  if (!m || !m[1]) return null;
  for (const seg of splitTopLevelCommas(m[1])) {
    if (/^to\s+/i.test(seg) || /(deg|rad|turn|grad)\s*$/i.test(seg) || /^(circle|ellipse|closest|farthest|at\b)/i.test(seg)) {
      continue; // skip direction / radial-shape tokens
    }
    const colorStr = seg.replace(/(\s+-?[\d.]+%)+\s*$/, '').trim();
    if (parseCssColor(colorStr)) return colorStr;
  }
  return null;
}

function applyStroke(node: SceneNode, params: Record<string, unknown>): void {
  if (params.stroke == null || !('strokes' in node)) {
    return;
  }
  (node as GeometryMixin).strokes = [solidPaint(params.stroke)];
  if (params.strokeWeight != null) {
    (node as MinimalStrokesMixin).strokeWeight = toNumber(params.strokeWeight, 1);
  }
  const align = String(params.strokeAlign ?? '');
  if (align === 'INSIDE' || align === 'OUTSIDE' || align === 'CENTER') {
    (node as MinimalStrokesMixin).strokeAlign = align;
  }
}

function clamp01(value: unknown, fallback: number): number {
  return Math.max(0, Math.min(1, toNumber(value, fallback)));
}

// Drop and inner shadows share every field except the type discriminant.
function buildShadowEffect(
  kind: 'DROP_SHADOW' | 'INNER_SHADOW',
  params: Record<string, unknown>
): DropShadowEffect | InnerShadowEffect {
  const { color, opacity } = parseHexColor(params.color ?? '#00000040');
  return {
    type: kind,
    color: {
      r: color.r,
      g: color.g,
      b: color.b,
      a: params.opacity != null ? toNumber(params.opacity, opacity) : opacity
    },
    offset: { x: toNumber(params.offsetX, 0), y: toNumber(params.offsetY, 4) },
    radius: toNumber(params.blur, 8),
    spread: toNumber(params.spread, 0),
    visible: true,
    blendMode: 'NORMAL'
  } as DropShadowEffect | InnerShadowEffect;
}

function buildDropShadow(params: Record<string, unknown>): DropShadowEffect {
  return buildShadowEffect('DROP_SHADOW', params) as DropShadowEffect;
}

const GRADIENT_TYPES = {
  linear: 'GRADIENT_LINEAR',
  radial: 'GRADIENT_RADIAL',
  angular: 'GRADIENT_ANGULAR',
  diamond: 'GRADIENT_DIAMOND'
} as const;

// Build ColorStops from structured {position, color} input (hex, optional 8-digit alpha).
// Positions default to an even spread when omitted.
function buildGradientStops(input: unknown): ColorStop[] {
  const arr = Array.isArray(input) ? input : [];
  const stops = arr.map((entry, i) => {
    const o = (entry ?? {}) as Record<string, unknown>;
    const { color, opacity } = parseHexColor(o.color);
    const position =
      o.position != null
        ? clamp01(o.position, i)
        : arr.length <= 1
          ? 0
          : i / (arr.length - 1);
    return { position, color: { r: color.r, g: color.g, b: color.b, a: opacity } };
  });
  if (stops.length < 2) {
    throw new Error('set_gradient needs at least 2 stops.');
  }
  return stops;
}

// Position a gradient within the layer. Linear reuses the CSS-angle helper. Radial/
// angular/diamond map the layer's unit space so `center` sits at gradient-space (0.5,0.5)
// and `radius` reaches gradient-space 0.5 (the edge). Defaults center (0.5,0.5), radius 0.5
// = identity = a gradient that fills the box. Uniform scale, so angular/diamond keep center.
function gradientPaintTransform(
  gradType: (typeof GRADIENT_TYPES)[keyof typeof GRADIENT_TYPES],
  params: Record<string, unknown>
): Transform {
  if (gradType === 'GRADIENT_LINEAR') {
    return linearGradientTransform(toNumber(params.angle, 180));
  }
  const cx = toNumber(params.centerX, 0.5);
  const cy = toNumber(params.centerY, 0.5);
  const r = Math.max(0.0001, toNumber(params.radius, 0.5));
  const s = 0.5 / r;
  return [
    [s, 0, 0.5 - s * cx],
    [0, s, 0.5 - s * cy]
  ];
}

// ponytail: no blendMode. plugin-typings 1.130 and the docs both list blendMode on
// NoiseEffectBase, but shipped Figma runtimes reject the key outright ("Unrecognized
// key(s) in object: 'blendMode'") — their noise schema predates it. NORMAL is the
// default, so omitting it costs nothing. The casts exist only to satisfy the typings,
// which are ahead of the runtime. Drop them (and restore blendMode) once the runtime
// catches up and a noise effect with blendMode applies cleanly.
function buildNoiseEffect(params: Record<string, unknown>): NoiseEffect {
  const { color, opacity } = parseHexColor(params.color ?? '#000000');
  const base = {
    type: 'NOISE' as const,
    color: { r: color.r, g: color.g, b: color.b, a: opacity },
    visible: true,
    noiseSize: Math.max(0.01, toNumber(params.noiseSize, 1.5)),
    density: clamp01(params.density, 0.4)
  };
  const noiseType = String(params.noiseType ?? 'monotone').toUpperCase();
  if (noiseType === 'DUOTONE') {
    const sec = parseHexColor(params.secondaryColor ?? '#ffffff');
    return {
      ...base,
      noiseType: 'DUOTONE',
      secondaryColor: { r: sec.color.r, g: sec.color.g, b: sec.color.b, a: sec.opacity }
    } as NoiseEffect;
  }
  if (noiseType === 'MULTITONE') {
    return { ...base, noiseType: 'MULTITONE', opacity: clamp01(params.opacity, 0.5) } as NoiseEffect;
  }
  return { ...base, noiseType: 'MONOTONE' } as NoiseEffect;
}

// Build one native effect for set_effect: inner-shadow | blur | noise | texture | glass.
// (Drop shadow keeps its own tool.)
function buildEffect(params: Record<string, unknown>): Effect {
  const kind = String(params.type ?? '').toLowerCase().replace(/_/g, '-');
  switch (kind) {
    case 'inner-shadow':
      return buildShadowEffect('INNER_SHADOW', params);
    case 'blur': {
      const bt = String(params.blurType ?? 'LAYER').toUpperCase();
      const type = bt.indexOf('BACKGROUND') === 0 ? 'BACKGROUND_BLUR' : 'LAYER_BLUR';
      return {
        type,
        blurType: 'NORMAL',
        radius: Math.max(0, toNumber(params.radius, 8)),
        visible: true
      } as BlurEffect;
    }
    case 'noise':
      return buildNoiseEffect(params);
    case 'texture':
      return {
        type: 'TEXTURE',
        visible: true,
        noiseSize: Math.max(0.01, toNumber(params.noiseSize, 0.5)),
        radius: Math.max(0, toNumber(params.radius, 20)),
        clipToShape: params.clipToShape != null ? Boolean(params.clipToShape) : true
      } as TextureEffect;
    case 'glass':
      return {
        type: 'GLASS',
        visible: true,
        lightIntensity: clamp01(params.lightIntensity, 0.5),
        lightAngle: toNumber(params.lightAngle, 130),
        refraction: clamp01(params.refraction, 0.3),
        depth: Math.max(1, toNumber(params.depth, 10)),
        dispersion: clamp01(params.dispersion, 0.2),
        radius: Math.max(0, toNumber(params.radius, 10))
      } as GlassEffect;
    default:
      throw new Error(
        `Unknown effect type "${kind}". Use inner-shadow | blur | noise | texture | glass.`
      );
  }
}

// min/max sizes are valid only on auto-layout frames and their direct children; anything
// else throws, so each one is applied on its own and a refusal is simply skipped.
// A number sets the limit, null clears it, undefined leaves it alone.
function applyMinMax(
  target: SceneNode,
  limits: { minWidth?: unknown; maxWidth?: unknown; minHeight?: unknown; maxHeight?: unknown }
): string[] {
  const applied: string[] = [];
  const keys = ['minWidth', 'maxWidth', 'minHeight', 'maxHeight'] as const;
  for (const key of keys) {
    const raw = limits[key];
    if (raw === undefined || !(key in target)) continue;
    const value = raw === null ? null : toNumber(raw, 0);
    if (value !== null && !(value > 0)) continue;
    try {
      (target as SceneNode & Record<typeof key, number | null>)[key] = value;
      applied.push(key);
    } catch {
      // not an auto-layout frame or child of one
    }
  }
  return applied;
}

// Set grid track types/sizes. All-default tracks (FLEX 1) are left untouched. Figma's docs
// mutate the live track objects in place; if a runtime ignores that, assign the whole array.
function applyGridTrackSizes(
  frame: FrameNode,
  key: 'gridRowSizes' | 'gridColumnSizes',
  tracks: DesignTreeTrack[] | undefined
): void {
  if (!tracks || tracks.length === 0 || tracks.every((t) => t.type === 'FLEX' && t.value === 1)) {
    return;
  }
  try {
    const live = frame[key];
    if (live.length !== tracks.length) return;
    tracks.forEach((t, i) => {
      const slot = live[i];
      if (!slot) return;
      slot.type = t.type;
      if (t.type === 'FIXED' || t.value !== 1) slot.value = t.value;
    });
    const after = frame[key];
    const stuck = tracks.every((t, i) => {
      const a = after[i];
      return Boolean(a) && a?.type === t.type && (t.type !== 'FIXED' || Math.abs((a?.value ?? 0) - t.value) < 0.5);
    });
    if (!stuck) {
      frame[key] = tracks.map((t) => ({ type: t.type, value: t.value }));
    }
  } catch (error) {
    console.warn(`html_to_design: could not set ${key}`, error);
  }
}

// Apply native Figma grid layout (Update 126) to a frame-like node.
// gridAutoTracks defaults to 'NONE', so setting the counts directly is safe; we still
// guard the assignment in case a track is being managed automatically.
function applyGridLayout(frame: FrameNode, params: Record<string, unknown>): void {
  frame.layoutMode = 'GRID';
  try {
    if (params.columns != null) {
      frame.gridColumnCount = Math.max(1, Math.round(toNumber(params.columns, 1)));
    }
    if (params.rows != null) {
      frame.gridRowCount = Math.max(1, Math.round(toNumber(params.rows, 1)));
    }
  } catch (error) {
    throw new Error(
      `Could not set grid track counts: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (params.columnGap != null) {
    frame.gridColumnGap = toNumber(params.columnGap, 0);
  }
  if (params.rowGap != null) {
    frame.gridRowGap = toNumber(params.rowGap, 0);
  }
}

async function resolveParentContainer(parentId: unknown): Promise<BaseNode & ChildrenMixin> {
  if (parentId) {
    const parent = await getNodeByIdGuarded(String(parentId));
    if (parent && 'appendChild' in parent) {
      return parent as BaseNode & ChildrenMixin;
    }
    throw new Error(`Parent node ${String(parentId)} not found or cannot contain children.`);
  }
  return figma.currentPage;
}

// The full font list is a slow scan of the machine's library; every text node used to
// re-run it to resolve its weight, which made html_to_design paints take tens of seconds.
let fontListCache: Promise<Font[]> | null = null;
function availableFonts(): Promise<Font[]> {
  if (!fontListCache) {
    fontListCache = figma.listAvailableFontsAsync().catch((e) => {
      fontListCache = null;
      throw e;
    });
  }
  return fontListCache;
}

async function loadFontForNewText(node: TextNode): Promise<void> {
  const fontName = node.fontName;
  if (fontName !== figma.mixed) {
    try {
      await figma.loadFontAsync(fontName);
      return;
    } catch {
      // fall through to a fallback font below
    }
  }
  const fonts = await availableFonts();
  const fallback = fonts[0]?.fontName ?? { family: 'Inter', style: 'Regular' };
  await figma.loadFontAsync(fallback);
  node.fontName = fallback;
}

async function loadFontForExistingText(node: TextNode): Promise<void> {
  const current =
    node.fontName === figma.mixed && node.characters.length > 0
      ? node.getRangeFontName(0, 1)
      : node.fontName;
  const fontName = current === figma.mixed ? { family: 'Inter', style: 'Regular' } : current;
  try {
    await figma.loadFontAsync(fontName);
    node.fontName = fontName;
  } catch {
    const fonts = await availableFonts();
    const fallback = fonts[0]?.fontName ?? { family: 'Inter', style: 'Regular' };
    await figma.loadFontAsync(fallback);
    node.fontName = fallback;
  }
}

const WEIGHT_ALIASES: Record<string, string[]> = {
  '100': ['Thin', 'Hairline'],
  '200': ['ExtraLight', 'Extra Light', 'UltraLight'],
  '300': ['Light'],
  '400': ['Regular', 'Normal', 'Book'],
  '500': ['Medium'],
  '600': ['SemiBold', 'Semi Bold', 'DemiBold', 'Demi Bold'],
  '700': ['Bold'],
  '800': ['ExtraBold', 'Extra Bold', 'UltraBold'],
  '900': ['Black', 'Heavy']
};

// Resolve a requested weight (number like 600, or a style name like "Semi Bold")
// against the styles the node's font family actually ships, load it, and return
// the FontName. Throws if the family has no matching weight.
async function resolveWeightFontName(node: TextNode, weight: unknown): Promise<FontName> {
  const base =
    node.fontName === figma.mixed
      ? node.characters.length > 0
        ? node.getRangeFontName(0, 1)
        : { family: 'Inter', style: 'Regular' }
      : node.fontName;
  const family = base === figma.mixed ? 'Inter' : base.family;

  const raw = String(weight).trim();
  const candidates = /^\d+$/.test(raw)
    ? WEIGHT_ALIASES[raw] ?? ['Regular']
    : [raw, ...(WEIGHT_ALIASES[raw] ?? [])];

  const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, '');
  const fonts = await availableFonts();
  const familyStyles = fonts
    .filter((f) => f.fontName.family === family)
    .map((f) => f.fontName.style);

  let match: string | undefined;
  for (const candidate of candidates) {
    match = familyStyles.find((style) => norm(style) === norm(candidate));
    if (match) {
      break;
    }
  }
  if (!match) {
    throw new Error(
      `Font "${family}" has no "${raw}" weight. Available: ${familyStyles.join(', ') || 'none'}.`
    );
  }

  const fontName = { family, style: match };
  await figma.loadFontAsync(fontName);
  return fontName;
}

// Apply a font weight to a whole text node.
async function applyTextWeight(node: TextNode, weight: unknown): Promise<void> {
  node.fontName = await resolveWeightFontName(node, weight);
}

// Apply variable-font axes (e.g. { wght: 550 }) on top of the node's current family/style.
// Static families and unknown axes are skipped; throws only when Figma rejects the font.
async function applyFontVariation(node: TextNode, variation: Record<string, number>): Promise<void> {
  const current = node.fontName === figma.mixed ? node.getRangeFontName(0, 1) : node.fontName;
  if (current === figma.mixed || typeof figma.getFontFamilyVariationAxes !== 'function') {
    return;
  }
  const axes = figma.getFontFamilyVariationAxes(current.family);
  if (!axes) {
    return;
  }
  const variationSettings: Record<string, number> = {};
  for (const [axis, value] of Object.entries(variation)) {
    if (axes.includes(axis) && Number.isFinite(value)) {
      variationSettings[axis] = value;
    }
  }
  if (Object.keys(variationSettings).length === 0) {
    return;
  }
  const fontName = { family: current.family, style: current.style, variationSettings };
  await figma.loadFontAsync(fontName);
  node.fontName = fontName;
}

function normalizeTextAlign(
  value: unknown
): 'LEFT' | 'CENTER' | 'RIGHT' | 'JUSTIFIED' | null {
  const v = String(value ?? '').toUpperCase();
  return v === 'LEFT' || v === 'CENTER' || v === 'RIGHT' || v === 'JUSTIFIED' ? v : null;
}

function normalizeTextVAlign(value: unknown): 'TOP' | 'CENTER' | 'BOTTOM' | null {
  const v = String(value ?? '').toUpperCase();
  return v === 'TOP' || v === 'CENTER' || v === 'BOTTOM' ? v : null;
}

function normalizeScaleMode(value: unknown): 'FILL' | 'FIT' | 'CROP' | 'TILE' {
  const v = String(value ?? '').toUpperCase();
  return v === 'FIT' || v === 'CROP' || v === 'TILE' ? v : 'FILL';
}

// Decode base64 image bytes (sent by the MCP server, which did the network/file
// IO the plugin sandbox can't) and register them as a Figma image.
function imagePaintFromBase64(base64: unknown, scaleMode: unknown): { paint: ImagePaint; image: Image } {
  const data = String(base64 ?? '');
  if (!data) {
    throw new Error('No image data received.');
  }
  let image: Image;
  try {
    image = figma.createImage(figma.base64Decode(data));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Figma rejected the image (${detail}). It accepts PNG, JPEG or GIF up to 4096 px per side; convert or resize and retry. For SVG use place_svg.`
    );
  }
  return {
    image,
    paint: { type: 'IMAGE', scaleMode: normalizeScaleMode(scaleMode), imageHash: image.hash }
  };
}

// ---- bind_variable ----
// One tool binds (or, with variable: null, unbinds) a variable on any bindable field.
const NODE_BIND_FIELDS: Record<string, VariableResolvedDataType> = {
  width: 'FLOAT', height: 'FLOAT', minWidth: 'FLOAT', maxWidth: 'FLOAT', minHeight: 'FLOAT', maxHeight: 'FLOAT',
  itemSpacing: 'FLOAT', counterAxisSpacing: 'FLOAT', gridRowGap: 'FLOAT', gridColumnGap: 'FLOAT',
  paddingLeft: 'FLOAT', paddingRight: 'FLOAT', paddingTop: 'FLOAT', paddingBottom: 'FLOAT',
  cornerRadius: 'FLOAT', topLeftRadius: 'FLOAT', topRightRadius: 'FLOAT', bottomLeftRadius: 'FLOAT', bottomRightRadius: 'FLOAT',
  strokeWeight: 'FLOAT', strokeTopWeight: 'FLOAT', strokeRightWeight: 'FLOAT', strokeBottomWeight: 'FLOAT', strokeLeftWeight: 'FLOAT',
  opacity: 'FLOAT', visible: 'BOOLEAN', characters: 'STRING'
};
const TEXT_BIND_FIELDS: Record<string, VariableResolvedDataType> = {
  fontSize: 'FLOAT', fontWeight: 'FLOAT', lineHeight: 'FLOAT', letterSpacing: 'FLOAT',
  paragraphSpacing: 'FLOAT', paragraphIndent: 'FLOAT', fontFamily: 'STRING', fontStyle: 'STRING'
};
const EFFECT_BIND_FIELDS: Record<string, VariableResolvedDataType> = {
  color: 'COLOR', radius: 'FLOAT', spread: 'FLOAT', offsetX: 'FLOAT', offsetY: 'FLOAT'
};
// Shorthands that fan out to several real fields.
const BIND_ALIASES: Record<string, string[]> = {
  padding: ['paddingLeft', 'paddingRight', 'paddingTop', 'paddingBottom'],
  paddingHorizontal: ['paddingLeft', 'paddingRight'],
  paddingVertical: ['paddingTop', 'paddingBottom'],
  gap: ['itemSpacing']
};

// Resolve a variable from an id, a local name ("Collection/name" or just "name"), or a library key.
async function resolveVariableRef(ref: string): Promise<Variable> {
  if (ref.indexOf('VariableID:') === 0) {
    const byId = await figma.variables.getVariableByIdAsync(ref);
    if (byId) return byId;
    throw new Error(`No variable with id ${ref}. Call list_variables_and_styles.`);
  }
  const [locals, collections] = await Promise.all([
    figma.variables.getLocalVariablesAsync(),
    figma.variables.getLocalVariableCollectionsAsync()
  ]);
  const collectionName = new Map<string, string>();
  for (const c of collections) collectionName.set(c.id, c.name);
  const lower = ref.toLowerCase();
  const matches = locals.filter(
    (v) =>
      v.name.toLowerCase() === lower ||
      `${collectionName.get(v.variableCollectionId) ?? ''}/${v.name}`.toLowerCase() === lower
  );
  if (matches.length === 1 && matches[0]) return matches[0];
  if (matches.length > 1) {
    const options = matches
      .map((v) => `${collectionName.get(v.variableCollectionId) ?? '?'}/${v.name} (${v.id})`)
      .join(', ');
    throw new Error(`"${ref}" matches several variables: ${options}. Pass the id or "Collection/name".`);
  }
  try {
    return await figma.variables.importVariableByKeyAsync(ref);
  } catch {
    throw new Error(`No variable named "${ref}" in this file (and it is not a library variable key). Call list_variables_and_styles.`);
  }
}

function assertVariableType(variable: Variable | null, expected: VariableResolvedDataType, field: string): void {
  if (variable && variable.resolvedType !== expected) {
    throw new Error(`"${field}" needs a ${expected} variable; "${variable.name}" is ${variable.resolvedType}.`);
  }
}

async function bindVariable(params: Record<string, unknown>): Promise<unknown> {
  const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
  if (!isSceneNode(node)) {
    throw new Error('bind_variable requires a scene node.');
  }
  const field = String(params.field ?? '').trim();
  if (!field) {
    throw new Error('bind_variable requires a field, e.g. "padding", "cornerRadius", "fontSize", "fill", "effect.radius".');
  }
  const ref = params.variable == null ? '' : String(params.variable).trim();
  const variable = ref ? await resolveVariableRef(ref) : null;
  const done = (bound: string[]) => ({
    id: node.id,
    name: node.name,
    bound,
    variable: variable ? { id: variable.id, name: variable.name, type: variable.resolvedType } : null
  });

  // Paints: fill / stroke bind the colour of the first solid paint.
  if (field === 'fill' || field === 'stroke') {
    const key = field === 'fill' ? 'fills' : 'strokes';
    if (!(key in node)) {
      throw new Error(`This node has no ${key}.`);
    }
    assertVariableType(variable, 'COLOR', field);
    const target = node as unknown as Record<'fills' | 'strokes', ReadonlyArray<Paint> | PluginAPI['mixed']>;
    const paints = target[key];
    if (paints === figma.mixed) {
      throw new Error(`${key} are mixed on this node; set a single ${field} first.`);
    }
    const index = paints.findIndex((p) => p.type === 'SOLID');
    const current = paints[index];
    if (index < 0 || !current || current.type !== 'SOLID') {
      throw new Error(`No solid ${field} to bind. Set a solid ${field} first (set_fill / set_stroke).`);
    }
    const next = paints.slice();
    next[index] = figma.variables.setBoundVariableForPaint(current, 'color', variable);
    target[key] = next;
    return done([field]);
  }

  // Effects: "effect.radius", optional effectIndex.
  if (field.indexOf('effect.') === 0) {
    const sub = field.slice('effect.'.length);
    const expected = EFFECT_BIND_FIELDS[sub];
    if (!expected) {
      throw new Error(`Unknown effect field "${sub}". Use effect.color | effect.radius | effect.spread | effect.offsetX | effect.offsetY.`);
    }
    if (!('effects' in node)) {
      throw new Error('This node does not support effects.');
    }
    assertVariableType(variable, expected, field);
    const effects = (node as BlendMixin).effects.slice();
    const index = Math.max(0, Math.floor(toNumber(params.effectIndex, 0)));
    const effect = effects[index];
    if (!effect) {
      throw new Error(`No effect at index ${index}; the node has ${effects.length}. Add one first (set_shadow / set_effect).`);
    }
    effects[index] = figma.variables.setBoundVariableForEffect(effect, sub as VariableBindableEffectField, variable);
    (node as BlendMixin).effects = effects;
    return done([field]);
  }

  // Typography.
  const textType = TEXT_BIND_FIELDS[field];
  if (textType) {
    if (node.type !== 'TEXT') {
      throw new Error(`"${field}" can only be bound on a text node.`);
    }
    assertVariableType(variable, textType, field);
    await loadFontForExistingText(node);
    const textField = field as VariableBindableTextField;
    if (params.start != null && params.end != null) {
      const start = Math.max(0, Math.floor(toNumber(params.start, 0)));
      const end = Math.min(node.characters.length, Math.floor(toNumber(params.end, node.characters.length)));
      node.setRangeBoundVariable(start, end, textField, variable);
    } else {
      node.setBoundVariable(textField, variable);
    }
    return done([field]);
  }

  // Plain node fields, including shorthands. Uniform cornerRadius / strokeWeight fall back
  // to the per-side fields when the node only exposes those.
  let targets = BIND_ALIASES[field] ?? [field];
  if (field === 'cornerRadius' && !('cornerRadius' in node) && 'topLeftRadius' in node) {
    targets = ['topLeftRadius', 'topRightRadius', 'bottomLeftRadius', 'bottomRightRadius'];
  }
  const bound: string[] = [];
  for (const target of targets) {
    const expected = NODE_BIND_FIELDS[target];
    if (!expected) {
      const all = Object.keys(NODE_BIND_FIELDS)
        .concat(Object.keys(BIND_ALIASES), Object.keys(TEXT_BIND_FIELDS), ['fill', 'stroke', 'effect.<field>'])
        .join(', ');
      throw new Error(`Unknown field "${field}". Bindable fields: ${all}.`);
    }
    assertVariableType(variable, expected, target);
    if (!(target in node)) {
      throw new Error(`This ${node.type.toLowerCase()} node has no "${target}" to bind.`);
    }
    try {
      node.setBoundVariable(target as VariableBindableNodeField, variable);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not bind "${target}": ${detail}`);
    }
    bound.push(target);
  }
  return done(bound);
}

// Figma Motion is Beta and missing on older desktop builds; fail with something actionable.
function availableAnimationStyles(): AvailableAnimationStyle[] {
  if (!figma.motion || typeof figma.motion.figmaAnimationStyles !== 'function') {
    throw new Error('Figma Motion is not available in this Figma build or file. Update Figma Desktop and retry.');
  }
  return figma.motion.figmaAnimationStyles();
}

// Local custom animation styles (Update 140). Absent on older builds: treat as none.
async function localCustomAnimationStyles(): Promise<CustomAnimationStyle[]> {
  if (typeof figma.getLocalCustomAnimationStylesAsync !== 'function') {
    return [];
  }
  try {
    return await figma.getLocalCustomAnimationStylesAsync();
  } catch {
    return [];
  }
}

// Figma reports style names as translation keys ("motion.preset_name.text_stagger").
// Show and match the readable tail instead: "text stagger".
function animationStyleLabel(name: string): string {
  const tail = name.slice(name.lastIndexOf('.') + 1);
  return tail.replace(/_/g, ' ').trim() || name;
}

function looseKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

// "Fade In" is not a style: it is the Opacity style with type 'fadeIn'. Each style lists
// its type options in props.type ("'fadeIn' | 'fadeOut' | 'custom' // default…"), so a
// request that names one of those options resolves to that style plus the type.
function animationStyleByTypeOption(
  styles: AvailableAnimationStyle[],
  wanted: string
): { style: AvailableAnimationStyle; type: string } | undefined {
  const key = looseKey(wanted);
  if (!key) return undefined;
  for (const style of styles) {
    const spec = style.props ? style.props['type'] : undefined;
    if (typeof spec !== 'string') continue;
    const options = spec.match(/'[^']+'/g) ?? [];
    for (const quoted of options) {
      const option = quoted.slice(1, -1);
      if (option !== 'custom' && looseKey(option) === key) {
        return { style, type: option };
      }
    }
  }
  return undefined;
}

function nonNegativeSeconds(value: unknown, fallback: number): number {
  const n = toNumber(value, fallback);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function selectAndReturn(node: SceneNode): { id: string; name: string; type: string } {
  // Selection only works on the current page. The node already exists by now, so a
  // failure here must not surface as a tool error (the caller would retry and duplicate it).
  try {
    figma.currentPage.selection = [node];
    figma.viewport.scrollAndZoomIntoView([node]);
  } catch {
    // node lives on another page: leave the selection alone
  }
  return { id: node.id, name: node.name, type: node.type };
}

// ---- Claude's cursor (in-panel chat) ----
// Figma gives plugins no real multiplayer cursor, so while a chat turn runs we draw
// one: a small locked layer at the top of the page that glides to whatever Claude
// just made or changed. It is a real layer, so it is removed before any command
// that reads or exports the canvas, when the turn ends, and when the plugin closes.
const CURSOR_KEY = 'designagentCursor';
const CURSOR_TIP = 2; // arrow tip offset inside its 18px box
const CURSOR_READS = /^(status|get_|list_|take_screenshot|export_|console_logs)/;
let cursorMode = false;
let cursorNode: FrameNode | null = null;
let cursorScale = 1;
let cursorPoint: { x: number; y: number } | null = null;
let cursorMove = 0; // token: a newer move cancels an older glide
let cursorReads = 0; // read/export commands in flight: the cursor must stay off the canvas
let cursorMoves = 0; // moves in flight: a restore must not cancel them

// Our own layer: never a design node. Auto-placement and node lists skip it.
// list_page_nodes with filters: search the current page (or one subtree) by name, type and
// text content. Type filters go through Figma's indexed findAllWithCriteria.
const SEARCHABLE_TYPES = new Set<string>([
  'FRAME', 'GROUP', 'SECTION', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE', 'TEXT', 'RECTANGLE',
  'ELLIPSE', 'VECTOR', 'LINE', 'POLYGON', 'STAR', 'BOOLEAN_OPERATION', 'SLICE'
]);

async function searchLayers(params: Record<string, unknown>): Promise<unknown> {
  const name = typeof params.name === 'string' ? params.name.trim().toLowerCase() : '';
  const text = typeof params.text === 'string' ? params.text.trim().toLowerCase() : '';
  const rawTypes = Array.isArray(params.type) ? params.type : params.type != null ? [params.type] : [];
  const types = rawTypes.map((t) => String(t).trim().toUpperCase()).filter(Boolean);
  const unknown = types.filter((t) => !SEARCHABLE_TYPES.has(t));
  if (unknown.length > 0) {
    throw new Error(`Unknown layer type ${unknown.join(', ')}. Use: ${Array.from(SEARCHABLE_TYPES).join(', ')}.`);
  }
  if (text && types.length > 0 && !types.includes('TEXT')) {
    throw new Error('"text" matches text layers, so "type" must include TEXT (or be left out).');
  }
  const limit = Math.min(200, Math.max(1, Math.round(toNumber(params.limit, 50))));

  let root: PageNode | (BaseNode & ChildrenMixin) = figma.currentPage;
  if (params.within != null) {
    const node = await getNodeByIdGuarded(String(params.within));
    let page: BaseNode | null = node;
    while (page && page.type !== 'PAGE') page = page.parent;
    if (!node || !isSceneNode(node) || page !== figma.currentPage || !('findAllWithCriteria' in node)) {
      throw new Error(`"within" must be a frame, group, section or component id on this page: ${String(params.within)}`);
    }
    root = node as BaseNode & ChildrenMixin;
  }

  const searchTypes = (text ? ['TEXT'] : types) as NodeType[];
  const candidates: SceneNode[] =
    searchTypes.length > 0
      ? (root as ChildrenMixin).findAllWithCriteria({ types: searchTypes })
      : (root as ChildrenMixin).findAll(() => true);

  const inCursor = (node: BaseNode): boolean => {
    for (let n: BaseNode | null = node; n && n.type !== 'PAGE'; n = n.parent) {
      if (isCursorLayer(n)) return true;
    }
    return false;
  };
  const matches = candidates.filter((node) => {
    if (name && !node.name.toLowerCase().includes(name)) return false;
    if (text && !(node.type === 'TEXT' && node.characters.toLowerCase().includes(text))) return false;
    return !inCursor(node);
  });

  const pathOf = (node: BaseNode): string => {
    const parts: string[] = [];
    for (let n = node.parent; n && n.type !== 'PAGE' && n.type !== 'DOCUMENT'; n = n.parent) {
      parts.unshift(n.name);
    }
    return parts.join(' › ');
  };
  const nodes = matches.slice(0, limit).map((node) => {
    const box = node as SceneNode & LayoutMixin;
    return {
      id: node.id,
      name: node.name,
      type: node.type,
      path: pathOf(node),
      width: 'width' in node ? Math.round(box.width) : 0,
      height: 'height' in node ? Math.round(box.height) : 0,
      ...(node.type === 'TEXT' ? { text: node.characters.slice(0, 80) } : {})
    };
  });
  return {
    page: figma.currentPage.name,
    count: matches.length,
    returned: nodes.length,
    ...(matches.length > nodes.length ? { truncated: true } : {}),
    nodes
  };
}

function isCursorLayer(node: BaseNode): boolean {
  try {
    return 'getPluginData' in node && node.getPluginData(CURSOR_KEY) === '1';
  } catch {
    return false;
  }
}

// Drawing needs an editable design file (not Dev Mode, FigJam or view-only).
function cursorAllowed(): boolean {
  return cursorMode && cursorReads === 0 && figma.editorType === 'figma';
}

function removeCursorNode(): void {
  cursorMove += 1;
  const node = cursorNode;
  cursorNode = null;
  try {
    if (node && !node.removed) {
      rememberOwnRemoval(node);
      node.remove();
    }
  } catch {
    // already gone
  }
}

// Leftovers from a crashed or force-closed run on the page we can see.
function sweepCursorNodes(): void {
  removeCursorNode();
  try {
    for (const child of figma.currentPage.children) {
      if (isCursorLayer(child)) {
        rememberOwnRemoval(child);
        child.remove();
      }
    }
  } catch {
    // page not ready
  }
}

async function buildCursorNode(): Promise<FrameNode> {
  const wrapper = figma.createFrame();
  wrapper.name = 'Claude';
  wrapper.fills = [];
  wrapper.clipsContent = false;
  wrapper.resize(18, 18);
  wrapper.setPluginData(CURSOR_KEY, '1');
  const arrow = figma.createNodeFromSvg(
    '<svg width="18" height="18" viewBox="0 0 18 18" xmlns="http://www.w3.org/2000/svg">' +
      '<path d="M2 2 L15.5 7.5 L9.6 9.6 L7.5 15.5 Z" fill="#d97757" stroke="#ffffff" stroke-width="1.5" stroke-linejoin="round"/></svg>'
  );
  arrow.name = 'Arrow';
  wrapper.appendChild(arrow);
  try {
    await figma.loadFontAsync({ family: 'Inter', style: 'Medium' });
    const label = figma.createFrame();
    label.name = 'Label';
    label.layoutMode = 'HORIZONTAL';
    label.primaryAxisSizingMode = 'AUTO';
    label.counterAxisSizingMode = 'AUTO';
    label.paddingLeft = 7;
    label.paddingRight = 7;
    label.paddingTop = 2;
    label.paddingBottom = 3;
    label.cornerRadius = 9;
    label.topLeftRadius = 2;
    label.fills = [{ type: 'SOLID', color: { r: 0.851, g: 0.467, b: 0.341 } }];
    const text = figma.createText();
    text.fontName = { family: 'Inter', style: 'Medium' };
    text.fontSize = 11;
    text.characters = 'Claude';
    text.fills = [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }];
    label.appendChild(text);
    wrapper.appendChild(label);
    label.x = 13;
    label.y = 15;
  } catch {
    // no Inter: the arrow alone is enough
  }
  wrapper.locked = true;
  return wrapper;
}

function placeCursor(node: FrameNode, point: { x: number; y: number }): void {
  node.x = point.x - CURSOR_TIP * cursorScale;
  node.y = point.y - CURSOR_TIP * cursorScale;
}

// The cursor layer, built if needed, sized for the current zoom and on top of the page.
async function ensureCursorNode(token: number): Promise<FrameNode | null> {
  if (!cursorAllowed()) {
    return null;
  }
  if (!cursorNode || cursorNode.removed) {
    const built = await buildCursorNode();
    // A read may have started (or the turn ended) while the font loaded.
    if (token !== cursorMove || !cursorAllowed()) {
      built.remove();
      return null;
    }
    cursorNode = built;
    cursorScale = 1;
  }
  const node = cursorNode;
  // Keep the cursor the same size on screen whatever the zoom.
  const wanted = 1 / Math.max(0.02, figma.viewport.zoom);
  if (Math.abs(wanted / cursorScale - 1) > 0.15) {
    node.locked = false;
    node.rescale(wanted / cursorScale);
    node.locked = true;
    cursorScale = wanted;
  }
  figma.currentPage.appendChild(node); // stay above whatever was just created
  return node;
}

// Put the cursor back where it was (after a read took it off the canvas), or at the
// middle of the view when the turn has not touched anything yet. No glide.
async function restoreCursor(): Promise<void> {
  if (!cursorAllowed() || cursorMoves > 0 || (cursorNode && !cursorNode.removed)) {
    return;
  }
  const token = (cursorMove += 1);
  try {
    const node = await ensureCursorNode(token);
    if (!node) {
      return;
    }
    cursorPoint = cursorPoint ?? { x: figma.viewport.center.x, y: figma.viewport.center.y };
    placeCursor(node, cursorPoint);
  } catch (error) {
    console.warn('cursor:', error instanceof Error ? error.message : String(error));
  }
}

async function moveCursorTo(nodeId: string): Promise<void> {
  if (!cursorMode || figma.editorType !== 'figma') {
    return;
  }
  const token = (cursorMove += 1);
  cursorMoves += 1;
  try {
    const target = await getNodeByIdGuarded(nodeId);
    if (token !== cursorMove || !cursorMode || !target || !('absoluteBoundingBox' in target)) {
      return;
    }
    const box = (target as SceneNode).absoluteBoundingBox;
    // Only nodes on the page we are looking at.
    let owner: BaseNode | null = target;
    while (owner && owner.type !== 'PAGE') {
      owner = owner.parent;
    }
    if (!box || owner !== figma.currentPage) {
      return;
    }
    const to = { x: box.x + box.width * 0.72, y: box.y + box.height * 0.72 };

    // Follow: pan (never zoom) when the target sits outside the view.
    const view = figma.viewport.bounds;
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    if (cx < view.x || cx > view.x + view.width || cy < view.y || cy > view.y + view.height) {
      figma.viewport.center = { x: cx, y: cy };
    }

    const node = await ensureCursorNode(token);
    if (!node) {
      return;
    }

    const from = cursorPoint ?? { x: to.x - 60 * cursorScale, y: to.y - 40 * cursorScale };
    const STEPS = 9;
    for (let step = 1; step <= STEPS; step++) {
      if (token !== cursorMove || node.removed) {
        return;
      }
      const t = 1 - Math.pow(1 - step / STEPS, 3); // ease-out
      const point = { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t };
      placeCursor(node, point);
      cursorPoint = point;
      await new Promise((done) => setTimeout(done, 28));
    }
  } catch (error) {
    console.warn('cursor:', error instanceof Error ? error.message : String(error));
  } finally {
    cursorMoves -= 1;
  }
}

// The node a finished command made or touched, if any.
function cursorTargetOf(result: unknown, params: Record<string, unknown>): string | null {
  const idOf = (value: unknown): string | null => {
    const id = value && typeof value === 'object' ? (value as { id?: unknown }).id : undefined;
    return typeof id === 'string' && id ? id : null;
  };
  const direct = idOf(result);
  if (direct) {
    return direct;
  }
  const list = result && typeof result === 'object' ? (result as { results?: unknown }).results : undefined;
  if (Array.isArray(list)) {
    for (let i = list.length - 1; i >= 0; i--) {
      const entry = list[i] as { ok?: unknown; result?: unknown } | undefined;
      const id = entry && entry.ok ? idOf(entry.result) : null;
      if (id) {
        return id;
      }
    }
  }
  return typeof params.nodeId === 'string' && params.nodeId ? params.nodeId : null;
}

let cursorLinger: ReturnType<typeof setTimeout> | null = null;

function setCursorMode(on: boolean): void {
  if (cursorLinger) {
    clearTimeout(cursorLinger);
    cursorLinger = null;
  }
  if (on) {
    // Present for the whole turn: start on the selection, or mid-view.
    cursorMode = true;
    const selected = figma.currentPage.selection[0];
    if (selected) {
      void moveCursorTo(selected.id);
    } else {
      void restoreCursor();
    }
    return;
  }
  // Let the last move land and be seen before the cursor leaves.
  cursorLinger = setTimeout(() => {
    cursorLinger = null;
    cursorMode = false;
    cursorPoint = null;
    sweepCursorNodes();
  }, 1500);
}

// Claude's cursor is a real layer: keep it off the canvas for as long as anything is
// reading or exporting the page, so it never shows up in a spec, a node list or a
// screenshot. The counter also stops a move that finishes mid-read from redrawing it.
async function runBridgeCommand(
  command: string,
  params: Record<string, unknown>
): Promise<unknown> {
  if (!CURSOR_READS.test(command)) {
    return runBridgeCommandInner(command, params);
  }
  cursorReads += 1;
  removeCursorNode();
  try {
    return await runBridgeCommandInner(command, params);
  } finally {
    cursorReads -= 1;
  }
}

async function runBridgeCommandInner(
  command: string,
  params: Record<string, unknown>
): Promise<unknown> {
  switch (command) {
    case 'status': {
      const selection = figma.currentPage.selection;
      const primary = selection[0];
      return {
        connected: true,
        fileName: figma.root.name || 'Untitled',
        page: figma.currentPage.name,
        selectionCount: selection.length,
        primary: primary ? { id: primary.id, name: primary.name, type: primary.type } : null,
        handEdits: handEdits.take()
      };
    }
    case 'get_design_md':
      return collectDesignMd();
    case 'get_spec': {
      const maxDepth = params.depth != null ? Math.max(0, Math.round(toNumber(params.depth, 0))) : undefined;
      if (params.nodeId != null || maxDepth !== undefined) {
        const target = params.nodeId != null
          ? await getNodeByIdGuarded(String(params.nodeId))
          : resolvePrimaryNode(figma.currentPage.selection);
        if (!isSceneNode(target)) {
          throw new Error('get_spec: pass a scene node id, or select a frame in Figma.');
        }
        const scoped = await analyzeNodeCoreAsync(target, { linkBase: fallbackLinkBase, maxDepth });
        return { selectedNode: scoped.selectedNode, intent: scoped.intent, uiSpec: scoped.uiSpec };
      }
      const core = await analyzePrimaryForBridge();
      return { selectedNode: core.selectedNode, intent: core.intent, uiSpec: core.uiSpec };
    }
    case 'list_page_nodes': {
      if (params.name != null || params.type != null || params.text != null || params.within != null) {
        return searchLayers(params);
      }
      const nodes = figma.currentPage.children.filter((child) => !isCursorLayer(child)).map((child) => ({
        id: child.id,
        name: child.name,
        type: child.type,
        x: 'x' in child ? Math.round((child as SceneNode & LayoutMixin).x) : 0,
        y: 'y' in child ? Math.round((child as SceneNode & LayoutMixin).y) : 0,
        width: 'width' in child ? Math.round((child as SceneNode & LayoutMixin).width) : 0,
        height: 'height' in child ? Math.round((child as SceneNode & LayoutMixin).height) : 0
      }));
      return { page: figma.currentPage.name, count: nodes.length, nodes };
    }
    case 'focus': {
      const nodeId = String(params.nodeId ?? '');
      const node = await getNodeByIdGuarded(nodeId);
      if (!isSceneNode(node)) {
        throw new Error(`Node not found: ${nodeId}`);
      }
      figma.currentPage.selection = [node];
      figma.viewport.scrollAndZoomIntoView([node]);
      return { focused: { id: node.id, name: node.name } };
    }
    case 'select': {
      const ids = Array.isArray(params.nodeIds)
        ? params.nodeIds.map(String)
        : params.nodeId
        ? [String(params.nodeId)]
        : [];
      const nodes: SceneNode[] = [];
      for (const id of ids) {
        const node = await getNodeByIdGuarded(id);
        if (isSceneNode(node)) {
          nodes.push(node);
        }
      }
      if (nodes.length === 0) {
        throw new Error('No valid nodes to select.');
      }
      figma.currentPage.selection = nodes;
      figma.viewport.scrollAndZoomIntoView(nodes);
      return { selected: nodes.map((node) => ({ id: node.id, name: node.name })) };
    }
    case 'annotate': {
      const nodeId = String(params.nodeId ?? '');
      const label = String(params.label ?? params.reason ?? '');
      if (!nodeId || !label) {
        throw new Error('annotate requires "nodeId" and "label".');
      }
      const node = await getNodeByIdGuarded(nodeId);
      if (!isSceneNode(node)) {
        throw new Error(`Node not found: ${nodeId}`);
      }
      await createAnnotationForNode({
        nodeId,
        nodeName: node.name,
        category: 'DesignAgent',
        reason: label,
        suggestion: String(params.suggestion ?? '')
      });
      return { annotated: { id: node.id, name: node.name }, label };
    }
    case 'create_frame': {
      const parent = await resolveParentContainer(params.parentId);
      const frame = figma.createFrame();
      if (params.name) {
        frame.name = String(params.name);
      }
      frame.resize(toNumber(params.width, 100), toNumber(params.height, 100));
      const layoutMode = String(params.layoutMode ?? '');
      if (layoutMode === 'HORIZONTAL' || layoutMode === 'VERTICAL') {
        frame.layoutMode = layoutMode;
        if (params.itemSpacing != null) {
          frame.itemSpacing = toNumber(params.itemSpacing, 0);
        }
        if (params.padding != null) {
          const pad = toNumber(params.padding, 0);
          frame.paddingTop = pad;
          frame.paddingRight = pad;
          frame.paddingBottom = pad;
          frame.paddingLeft = pad;
        }
      } else if (layoutMode === 'GRID') {
        applyGridLayout(frame, params);
      }
      if (params.fill != null) {
        frame.fills = [solidPaint(params.fill)];
      }
      if (params.cornerRadius != null) {
        frame.cornerRadius = toNumber(params.cornerRadius, 0);
      }
      applyStroke(frame, params);
      parent.appendChild(frame);
      if (isCanvas(parent)) {
        placeOnPage(frame, params.x, params.y, parent);
      }
      return selectAndReturn(frame);
    }
    case 'create_rectangle':
    case 'create_ellipse': {
      const parent = await resolveParentContainer(params.parentId);
      const node = command === 'create_ellipse' ? figma.createEllipse() : figma.createRectangle();
      if (params.name) {
        node.name = String(params.name);
      }
      node.resize(toNumber(params.width, 100), toNumber(params.height, 100));
      if (params.fill != null) {
        node.fills = [solidPaint(params.fill)];
      }
      if (command === 'create_rectangle' && params.cornerRadius != null) {
        (node as RectangleNode).cornerRadius = toNumber(params.cornerRadius, 0);
      }
      applyStroke(node, params);
      parent.appendChild(node);
      if (isCanvas(parent)) {
        placeOnPage(node, params.x, params.y, parent);
      }
      return selectAndReturn(node);
    }
    case 'create_text': {
      const parent = await resolveParentContainer(params.parentId);
      const text = figma.createText();
      parent.appendChild(text);
      await loadFontForNewText(text);
      text.characters = String(params.characters ?? '');
      if (params.weight != null) {
        try {
          await applyTextWeight(text, params.weight);
        } catch {
          // keep the default font if the requested weight isn't available
        }
      }
      if (params.fontSize != null) {
        text.fontSize = toNumber(params.fontSize, 16);
      }
      if (params.color != null) {
        text.fills = [solidPaint(params.color)];
      }
      const createAlign = normalizeTextAlign(params.align);
      if (createAlign) {
        text.textAlignHorizontal = createAlign;
      }
      if (params.name) {
        text.name = String(params.name);
      }
      if (isCanvas(parent)) {
        placeOnPage(text, params.x, params.y, parent);
      }
      return selectAndReturn(text);
    }
    case 'set_text': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!node || node.type !== 'TEXT') {
        throw new Error('set_text requires the id of a text node.');
      }
      await loadFontForExistingText(node);
      node.characters = String(params.characters ?? '');
      return { id: node.id, name: node.name };
    }
    case 'set_fill': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!isSceneNode(node) || !('fills' in node)) {
        throw new Error('set_fill requires a node that supports fills.');
      }
      (node as GeometryMixin).fills = [solidPaint(params.color)];
      return { id: node.id, name: node.name };
    }
    case 'set_corner_radius': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!isSceneNode(node) || !('cornerRadius' in node)) {
        throw new Error('set_corner_radius requires a node with corners (frame, rectangle, component).');
      }
      const corner = node as SceneNode & {
        cornerRadius: number | symbol;
        topLeftRadius?: number;
        topRightRadius?: number;
        bottomLeftRadius?: number;
        bottomRightRadius?: number;
      };
      const perCorner =
        params.topLeft != null ||
        params.topRight != null ||
        params.bottomLeft != null ||
        params.bottomRight != null;
      if (perCorner) {
        if (!('topLeftRadius' in corner)) {
          throw new Error('This node does not support per-corner radius.');
        }
        if (params.topLeft != null) corner.topLeftRadius = toNumber(params.topLeft, 0);
        if (params.topRight != null) corner.topRightRadius = toNumber(params.topRight, 0);
        if (params.bottomLeft != null) corner.bottomLeftRadius = toNumber(params.bottomLeft, 0);
        if (params.bottomRight != null) corner.bottomRightRadius = toNumber(params.bottomRight, 0);
      } else {
        corner.cornerRadius = toNumber(params.radius, 0);
      }
      return { id: node.id, name: node.name };
    }
    case 'set_stroke': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!isSceneNode(node) || !('strokes' in node)) {
        throw new Error('set_stroke requires a node that supports strokes.');
      }
      applyStroke(node, {
        stroke: params.color,
        strokeWeight: params.weight,
        strokeAlign: params.align
      });
      return { id: node.id, name: node.name };
    }
    case 'set_shadow': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!isSceneNode(node) || !('effects' in node)) {
        throw new Error('set_shadow requires a node that supports effects.');
      }
      (node as BlendMixin).effects = [buildDropShadow(params)];
      return { id: node.id, name: node.name };
    }
    case 'set_gradient': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!isSceneNode(node) || !('fills' in node)) {
        throw new Error('set_gradient requires a node that supports fills.');
      }
      const kind = String(params.type ?? 'linear').toLowerCase();
      const gradType = GRADIENT_TYPES[kind as keyof typeof GRADIENT_TYPES];
      if (!gradType) {
        throw new Error(`Unknown gradient type "${kind}". Use linear | radial | angular | diamond.`);
      }
      const paint: GradientPaint = {
        type: gradType,
        gradientTransform: gradientPaintTransform(gradType, params),
        gradientStops: buildGradientStops(params.stops)
      };
      (node as GeometryMixin).fills = [paint];
      return { id: node.id, name: node.name };
    }
    case 'set_effect': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!isSceneNode(node) || !('effects' in node)) {
        throw new Error('set_effect requires a node that supports effects.');
      }
      const existing = params.append ? (node as BlendMixin).effects : [];
      (node as BlendMixin).effects = [...existing, buildEffect(params)];
      return { id: node.id, name: node.name };
    }
    case 'set_text_style': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!node || node.type !== 'TEXT') {
        throw new Error('set_text_style requires the id of a text node.');
      }
      if (params.weight != null) {
        await applyTextWeight(node, params.weight);
      } else if (params.fontSize != null) {
        await loadFontForExistingText(node);
      }
      if (params.fontSize != null) {
        node.fontSize = toNumber(params.fontSize, 16);
      }
      if (params.color != null) {
        node.fills = [solidPaint(params.color)];
      }
      const alignH = normalizeTextAlign(params.align);
      if (alignH) {
        node.textAlignHorizontal = alignH;
      }
      const alignV = normalizeTextVAlign(params.valign);
      if (alignV) {
        node.textAlignVertical = alignV;
      }
      const wrap = String(params.wrap ?? '').toUpperCase();
      if (wrap === 'AUTO' || wrap === 'BALANCE' || wrap === 'PRETTY') {
        node.textWrapStyle = wrap;
      }
      if (params.variation && typeof params.variation === 'object') {
        await loadFontForExistingText(node);
        await applyFontVariation(node, params.variation as Record<string, number>);
      }
      return { id: node.id, name: node.name };
    }
    case 'rename': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!node || node.type === 'DOCUMENT') {
        throw new Error('rename requires a node id.');
      }
      node.name = String(params.name ?? '').trim() || node.name;
      return { id: node.id, name: node.name };
    }
    case 'set_auto_layout': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!isSceneNode(node) || !('layoutMode' in node)) {
        throw new Error('set_auto_layout requires a frame, component, or instance node.');
      }
      const frame = node as FrameNode;
      const mode = String(params.layoutMode ?? '').toUpperCase();
      if (mode === 'NONE') {
        frame.layoutMode = 'NONE';
        return { id: frame.id, name: frame.name, layoutMode: 'NONE' };
      }
      if (mode === 'HORIZONTAL' || mode === 'VERTICAL') {
        frame.layoutMode = mode;
      } else if (frame.layoutMode === 'NONE' || frame.layoutMode === 'GRID') {
        // No axis given: infer axis, spacing and padding from the children's positions.
        const inferred = applyAutoLayoutFix(frame);
        if (!inferred.ok) {
          throw new Error(inferred.message);
        }
      }
      if (params.itemSpacing != null) {
        frame.itemSpacing = toNumber(params.itemSpacing, 0);
      }
      if (params.padding != null) {
        const pad = params.padding;
        if (typeof pad === 'object') {
          const p = pad as Record<string, unknown>;
          if (p.top != null) frame.paddingTop = toNumber(p.top, 0);
          if (p.right != null) frame.paddingRight = toNumber(p.right, 0);
          if (p.bottom != null) frame.paddingBottom = toNumber(p.bottom, 0);
          if (p.left != null) frame.paddingLeft = toNumber(p.left, 0);
        } else {
          const n = toNumber(pad, 0);
          frame.paddingTop = n;
          frame.paddingRight = n;
          frame.paddingBottom = n;
          frame.paddingLeft = n;
        }
      }
      const primary = String(params.primaryAxisAlign ?? '').toUpperCase();
      if (['MIN', 'CENTER', 'MAX', 'SPACE_BETWEEN', 'SPACE_AROUND', 'SPACE_EVENLY'].includes(primary)) {
        frame.primaryAxisAlignItems = primary as FrameNode['primaryAxisAlignItems'];
      }
      const counter = String(params.counterAxisAlign ?? '').toUpperCase();
      if (['MIN', 'CENTER', 'MAX', 'BASELINE'].includes(counter)) {
        frame.counterAxisAlignItems = counter as FrameNode['counterAxisAlignItems'];
      }
      const sizing = String(params.sizing ?? '').toUpperCase();
      if (sizing === 'HUG' || sizing === 'FIXED') {
        frame.primaryAxisSizingMode = sizing === 'HUG' ? 'AUTO' : 'FIXED';
        frame.counterAxisSizingMode = sizing === 'HUG' ? 'AUTO' : 'FIXED';
      }
      if (params.wrap != null) {
        if (frame.layoutMode !== 'HORIZONTAL' && frame.layoutMode !== 'VERTICAL') {
          throw new Error('wrap needs layoutMode HORIZONTAL or VERTICAL.');
        }
        try {
          frame.layoutWrap = params.wrap ? 'WRAP' : 'NO_WRAP';
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new Error(`Could not set wrap (${detail}). Wrapping a VERTICAL layout needs a recent Figma build.`);
        }
        if (params.wrap) {
          // Wrapping only happens against a fixed main-axis size.
          frame.primaryAxisSizingMode = 'FIXED';
        }
      }
      if (frame.layoutWrap === 'WRAP') {
        if (params.counterAxisSpacing != null) {
          frame.counterAxisSpacing = toNumber(params.counterAxisSpacing, 0);
        }
        const content = String(params.counterAxisAlignContent ?? '').toUpperCase();
        if (content === 'AUTO' || content === 'SPACE_BETWEEN') {
          frame.counterAxisAlignContent = content;
        }
      }
      applyMinMax(frame, params);
      return {
        id: frame.id,
        name: frame.name,
        layoutMode: frame.layoutMode,
        itemSpacing: frame.itemSpacing,
        padding: [frame.paddingTop, frame.paddingRight, frame.paddingBottom, frame.paddingLeft],
        wrap: frame.layoutWrap === 'WRAP',
        minWidth: frame.minWidth,
        maxWidth: frame.maxWidth,
        minHeight: frame.minHeight,
        maxHeight: frame.maxHeight
      };
    }
    case 'set_instance_property': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!node || node.type !== 'INSTANCE') {
        throw new Error('set_instance_property requires the id of a component instance.');
      }
      const input =
        params.properties && typeof params.properties === 'object'
          ? (params.properties as Record<string, unknown>)
          : {};
      const defs = node.componentProperties;
      const available = Object.keys(defs);
      const resolved: Record<string, string | boolean> = {};
      for (const [key, value] of Object.entries(input)) {
        // Accept the clean label ("Label") or the full key ("Label#123:0").
        const full = key in defs ? key : available.find((d) => d.split('#')[0] === key);
        if (!full) {
          throw new Error(
            `Instance has no property "${key}". Available: ${available.map((d) => d.split('#')[0]).join(', ') || 'none'}.`
          );
        }
        resolved[full] = typeof value === 'boolean' ? value : String(value);
      }
      if (Object.keys(resolved).length === 0) {
        throw new Error('Pass properties: { name: value } to set.');
      }
      node.setProperties(resolved);
      return { id: node.id, name: node.name, set: Object.keys(resolved).map((k) => k.split('#')[0]) };
    }
    case 'create_component': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!isSceneNode(node)) {
        throw new Error('create_component requires a scene node id (usually a frame).');
      }
      const component = figma.createComponentFromNode(node);
      if (params.name) {
        component.name = String(params.name);
      }
      return { ...selectAndReturn(component), key: component.key };
    }
    case 'bind_variable':
      return bindVariable(params);
    case 'list_variables_and_styles': {
      const LIMIT = 500;
      const [collections, variables, paintStyles, textStyles, effectStyles] = await Promise.all([
        figma.variables.getLocalVariableCollectionsAsync(),
        figma.variables.getLocalVariablesAsync(),
        figma.getLocalPaintStylesAsync(),
        figma.getLocalTextStylesAsync(),
        figma.getLocalEffectStylesAsync()
      ]);
      const byCollection = new Map<string, { id: string; name: string; modes: string[]; variables: Array<{ id: string; name: string; type: string; value?: string }> }>();
      const defaultModeOf = new Map<string, string>();
      for (const c of collections) {
        byCollection.set(c.id, { id: c.id, name: c.name, modes: c.modes.map((m) => m.name), variables: [] });
        defaultModeOf.set(c.id, c.defaultModeId);
      }
      for (const v of variables.slice(0, LIMIT)) {
        // Default-mode value so an agent can pick the token that matches a hex; aliases show as "→ id".
        const modeId = defaultModeOf.get(v.variableCollectionId);
        const raw = modeId ? v.valuesByMode[modeId] : undefined;
        const value =
          raw === undefined
            ? undefined
            : typeof raw === 'object' && 'type' in raw && raw.type === 'VARIABLE_ALIAS'
              ? `→ ${raw.id}`
              : formatVariableValue(raw, v.resolvedType);
        byCollection.get(v.variableCollectionId)?.variables.push({ id: v.id, name: v.name, type: v.resolvedType, value });
      }
      const brief = (s: BaseStyle) => ({ id: s.id, name: s.name });
      return {
        collections: Array.from(byCollection.values()),
        variablesTruncated: variables.length > LIMIT,
        styles: {
          paint: paintStyles.slice(0, LIMIT).map(brief),
          text: textStyles.slice(0, LIMIT).map((s) => ({ ...brief(s), fontSize: s.fontSize, fontName: s.fontName })),
          effect: effectStyles.slice(0, LIMIT).map(brief)
        }
      };
    }
    case 'set_image': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!isSceneNode(node) || !('fills' in node)) {
        throw new Error('set_image requires a node that supports fills.');
      }
      const { paint } = imagePaintFromBase64(params.imageBase64, params.scaleMode);
      (node as GeometryMixin).fills = [paint];
      return { id: node.id, name: node.name };
    }
    case 'place_image': {
      const parent = await resolveParentContainer(params.parentId);
      const { paint, image } = imagePaintFromBase64(params.imageBase64, params.scaleMode);
      const size = await image.getSizeAsync();
      const rect = figma.createRectangle();
      if (params.name) {
        rect.name = String(params.name);
      }
      const width = params.width != null ? toNumber(params.width, size.width) : size.width;
      const height = params.height != null ? toNumber(params.height, size.height) : size.height;
      rect.resize(Math.max(1, width), Math.max(1, height));
      rect.fills = [paint];
      parent.appendChild(rect);
      if (isCanvas(parent)) {
        placeOnPage(rect, params.x, params.y, parent);
      }
      return { ...selectAndReturn(rect), width, height };
    }
    case 'place_svg': {
      const parent = await resolveParentContainer(params.parentId);
      const svg = String(params.svg ?? '').trim();
      if (!svg.startsWith('<')) {
        throw new Error('place_svg needs SVG markup.');
      }
      const node = figma.createNodeFromSvg(svg);
      if (params.name) {
        node.name = String(params.name);
      }
      parent.appendChild(node);
      // Size to width/height keeping the aspect ratio when only one is given.
      const w = params.width != null ? toNumber(params.width, node.width) : null;
      const h = params.height != null ? toNumber(params.height, node.height) : null;
      if (w != null || h != null) {
        const ratio = node.height > 0 ? node.width / node.height : 1;
        const width = w ?? (h as number) * ratio;
        const height = h ?? width / ratio;
        node.rescale(Math.max(0.01, width / Math.max(1, node.width)));
        node.resize(Math.max(1, width), Math.max(1, height));
      }
      if (isCanvas(parent)) {
        placeOnPage(node, params.x, params.y, parent);
      }
      return { ...selectAndReturn(node), width: node.width, height: node.height };
    }
    case 'move': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!isSceneNode(node) || !('x' in node)) {
        throw new Error('move requires a node with a position.');
      }
      const layout = node as SceneNode & LayoutMixin;
      if (params.x != null) {
        layout.x = toNumber(params.x, layout.x);
      }
      if (params.y != null) {
        layout.y = toNumber(params.y, layout.y);
      }
      return { ...selectAndReturn(node), x: layout.x, y: layout.y };
    }
    case 'resize': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!isSceneNode(node) || !('resize' in node)) {
        throw new Error('resize is not supported for this node.');
      }
      const layout = node as SceneNode & LayoutMixin;
      const width = toNumber(params.width, layout.width);
      const height = toNumber(params.height, layout.height);
      layout.resize(Math.max(1, width), Math.max(1, height));
      const limits = applyMinMax(node, params);
      const wanted = ['minWidth', 'maxWidth', 'minHeight', 'maxHeight'].filter((k) => params[k] !== undefined);
      if (wanted.length > limits.length) {
        throw new Error(
          `Resized, but could not set ${wanted.filter((k) => limits.indexOf(k) < 0).join(', ')}: min/max sizes need an auto-layout frame or a direct child of one, and positive values.`
        );
      }
      return { ...selectAndReturn(node), width: layout.width, height: layout.height };
    }
    case 'reparent': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!isSceneNode(node)) {
        throw new Error('reparent requires a valid node.');
      }
      const parent = await resolveParentContainer(params.parentId);
      if (params.index != null) {
        parent.insertChild(toNumber(params.index, 0), node);
      } else {
        parent.appendChild(node);
      }
      if (parent.type === 'PAGE' && 'x' in node) {
        const layout = node as SceneNode & LayoutMixin;
        if (params.x != null) layout.x = toNumber(params.x, layout.x);
        if (params.y != null) layout.y = toNumber(params.y, layout.y);
      }
      return { ...selectAndReturn(node), parent: parent.id };
    }
    case 'delete': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!isSceneNode(node)) {
        throw new Error('delete requires a valid node.');
      }
      const info = { id: node.id, name: node.name };
      node.remove();
      return { deleted: info };
    }
    case 'clone': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!isSceneNode(node) || !('clone' in node)) {
        throw new Error('clone is not supported for this node.');
      }
      const copy = (node as SceneNode & { clone(): SceneNode }).clone();
      if (params.parentId != null) {
        const parent = await resolveParentContainer(params.parentId);
        parent.appendChild(copy);
      }
      if ('x' in copy) {
        const layout = copy as SceneNode & LayoutMixin;
        if (params.x != null) layout.x = toNumber(params.x, layout.x);
        if (params.y != null) layout.y = toNumber(params.y, layout.y);
      }
      return selectAndReturn(copy);
    }
    case 'group': {
      const ids = Array.isArray(params.nodeIds) ? params.nodeIds.map(String) : [];
      const nodes: SceneNode[] = [];
      for (const id of ids) {
        const found = await getNodeByIdGuarded(id);
        if (isSceneNode(found)) {
          nodes.push(found);
        }
      }
      if (nodes.length < 1) {
        throw new Error('group requires at least one valid node.');
      }
      const firstNode = nodes[0];
      const parent = (firstNode && firstNode.parent) || figma.currentPage;
      const group = figma.group(nodes, parent as BaseNode & ChildrenMixin);
      if (params.name) {
        group.name = String(params.name);
      }
      return selectAndReturn(group);
    }
    case 'ungroup': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!isSceneNode(node)) {
        throw new Error('ungroup requires a valid node.');
      }
      if (node.type !== 'GROUP') {
        throw new Error('ungroup requires a group node.');
      }
      const children = figma.ungroup(node);
      return { ungrouped: children.map((child) => ({ id: child.id, name: child.name })) };
    }
    case 'set_opacity': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!isSceneNode(node) || !('opacity' in node)) {
        throw new Error('set_opacity is not supported for this node.');
      }
      (node as SceneNode & MinimalBlendMixin).opacity = Math.max(
        0,
        Math.min(1, toNumber(params.opacity, 1))
      );
      return { id: node.id, name: node.name };
    }
    case 'set_rotation': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!isSceneNode(node) || !('rotation' in node)) {
        throw new Error('set_rotation is not supported for this node.');
      }
      (node as SceneNode & LayoutMixin).rotation = toNumber(params.rotation, 0);
      return { id: node.id, name: node.name };
    }
    case 'instantiate_component': {
      let component: ComponentNode | null = null;
      if (params.componentKey) {
        component = await figma.importComponentByKeyAsync(String(params.componentKey));
      } else if (params.componentId) {
        const found = await getNodeByIdGuarded(String(params.componentId));
        if (found && found.type === 'COMPONENT') {
          component = found;
        } else if (found && found.type === 'COMPONENT_SET') {
          component = found.defaultVariant;
        } else {
          throw new Error('componentId must reference a COMPONENT or COMPONENT_SET.');
        }
      } else {
        throw new Error('instantiate_component requires componentId or componentKey.');
      }
      if (!component) {
        throw new Error('Component not found.');
      }
      const instance = component.createInstance();
      const parent = await resolveParentContainer(params.parentId);
      parent.appendChild(instance);
      if (isCanvas(parent)) {
        placeOnPage(instance, params.x, params.y, parent);
      }
      return selectAndReturn(instance);
    }
    case 'list_animation_styles': {
      const custom = await localCustomAnimationStyles();
      return {
        styles: [
          ...availableAnimationStyles().map((s) => ({
            styleId: s.styleId,
            name: animationStyleLabel(s.name),
            type: 'FIGMA' as const,
            description: s.description ?? null,
            props: s.props ?? null
          })),
          // Custom styles are fixed bundles: they take a timelineOffset but no duration or props.
          ...custom.map((s) => ({
            styleId: s.id,
            name: s.name,
            type: 'CUSTOM' as const,
            description: s.description || null,
            contains: s.animationEntries.map((e) => e.name)
          }))
        ]
      };
    }
    case 'apply_animation': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!isSceneNode(node)) {
        throw new Error('apply_animation requires a scene node.');
      }
      const wanted = String(params.styleId ?? '').trim();
      if (!wanted) {
        throw new Error('apply_animation requires a styleId. Call list_animation_styles.');
      }
      // Accept the id or the display name; models often pass "Fade in" rather than the id.
      const styles = availableAnimationStyles();
      const lower = wanted.toLowerCase();
      let style =
        styles.find((s) => s.styleId === wanted) ??
        styles.find(
          (s) =>
            s.styleId.toLowerCase() === lower ||
            s.name.toLowerCase() === lower ||
            looseKey(animationStyleLabel(s.name)) === looseKey(wanted)
        );
      let impliedType: string | undefined;
      let customNames: string[] = [];
      if (!style) {
        const customStyles = await localCustomAnimationStyles();
        const custom =
          customStyles.find((s) => s.id === wanted) ?? customStyles.find((s) => s.name.toLowerCase() === lower);
        if (custom) {
          const customConfig: CustomAnimationStyleConfiguration =
            params.timelineOffset != null
              ? { type: 'CUSTOM', timelineOffset: nonNegativeSeconds(params.timelineOffset, 0) }
              : { type: 'CUSTOM' };
          const ignored = ['duration', 'props'].filter((k) => params[k] != null);
          try {
            const appliedId = node.applyAnimationStyle(custom.id, customConfig);
            return {
              id: node.id,
              name: node.name,
              styleId: custom.id,
              type: 'CUSTOM',
              appliedId,
              ...(ignored.length ? { ignored, note: 'Custom styles take only timelineOffset.' } : {})
            };
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new Error(`Could not apply custom style "${custom.name}": ${detail}`);
          }
        }
        customNames = customStyles.map((s) => `${s.name} (custom)`);
        const byOption = animationStyleByTypeOption(styles, wanted);
        style = byOption?.style;
        impliedType = byOption?.type;
      }
      if (!style) {
        const names = styles.map((s) => s.styleId).concat(customNames).join(', ');
        throw new Error(
          `No animation style "${wanted}". Available: ${names || 'none in this file'}. Variants such as fade in / slide in are the "type" prop of a style (see list_animation_styles).`
        );
      }
      const config: { duration?: number; timelineOffset?: number; props?: Record<string, unknown> } = {};
      if (params.duration != null) {
        config.duration = nonNegativeSeconds(params.duration, 0.3);
      }
      if (params.timelineOffset != null) {
        config.timelineOffset = nonNegativeSeconds(params.timelineOffset, 0);
      }
      if (params.props && typeof params.props === 'object') {
        config.props = params.props as Record<string, unknown>;
      }
      if (impliedType && !(config.props && 'type' in config.props)) {
        config.props = { ...(config.props ?? {}), type: impliedType };
      }
      try {
        const appliedId = node.applyAnimationStyle(style.styleId, config as AnimationStyleConfiguration);
        return { id: node.id, name: node.name, styleId: style.styleId, appliedId };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const hints: string[] = [];
        if (config.props) {
          hints.push(
            style.props
              ? `Valid props for "${style.name}": ${JSON.stringify(style.props)}.`
              : `"${style.name}" takes no props; retry without properties.`
          );
        }
        if (typeof node.getTopLevelFrame === 'function' && !node.getTopLevelFrame()) {
          hints.push('The node is not inside a top-level frame; move it into a frame on the page first.');
        }
        throw new Error([`Could not apply "${style.name}": ${detail}`, ...hints].join(' '));
      }
    }
    case 'remove_animation': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!isSceneNode(node)) {
        throw new Error('remove_animation requires a scene node.');
      }
      const appliedId = String(params.appliedId ?? '');
      if (!appliedId) {
        throw new Error('remove_animation requires the appliedId returned by apply_animation.');
      }
      node.removeAnimationStyle(appliedId);
      return { id: node.id, name: node.name, removed: appliedId };
    }
    case 'get_animations': {
      const node = await getNodeByIdGuarded(String(params.nodeId ?? ''));
      if (!isSceneNode(node)) {
        throw new Error('get_animations requires a scene node.');
      }
      return {
        animations: node.animationStyles.map((a) => ({
          id: a.id,
          styleId: a.styleId,
          name: a.name,
          type: a.type ?? 'FIGMA',
          duration: 'duration' in a ? a.duration ?? null : null,
          props: 'props' in a ? a.props ?? null : null
        }))
      };
    }
    case 'batch': {
      const ops = Array.isArray(params.operations) ? params.operations : [];
      const results: Array<{ ok: boolean; command: string; result?: unknown; error?: string }> = [];
      for (const entry of ops) {
        const op = (entry ?? {}) as { command?: unknown; params?: unknown };
        const subCommand = String(op.command ?? '');
        const subParams =
          op.params && typeof op.params === 'object' ? (op.params as Record<string, unknown>) : {};
        if (subCommand === 'batch') {
          results.push({ ok: false, command: subCommand, error: 'Nested batch is not allowed.' });
          continue;
        }
        try {
          results.push({ ok: true, command: subCommand, result: await runBridgeCommand(subCommand, subParams) });
        } catch (error) {
          results.push({
            ok: false,
            command: subCommand,
            error: error instanceof Error ? error.message : String(error)
          });
        }
      }
      // Optional trailing screenshot so the caller sees the result without a second round trip.
      // true → the first node an op returned/targeted; a string → that node id.
      const shot = params.screenshot;
      if (shot) {
        let targetId = typeof shot === 'string' ? shot : '';
        if (!targetId) {
          for (const r of results) {
            const id = r.ok && r.result && typeof r.result === 'object' ? (r.result as { id?: unknown }).id : undefined;
            if (typeof id === 'string') {
              targetId = id;
              break;
            }
          }
        }
        if (!targetId) {
          for (const entry of ops) {
            const p = (entry as { params?: { nodeId?: unknown } } | null)?.params;
            if (p && typeof p.nodeId === 'string') {
              targetId = p.nodeId;
              break;
            }
          }
        }
        if (targetId) {
          try {
            // Same rule as a standalone screenshot: no cursor layer while exporting.
            // batch has a 60s budget in all, so its screenshot waits at most 30s for a paint.
            const image = await runBridgeCommand('take_screenshot', {
              nodeId: targetId,
              scale: params.screenshotScale ?? 1,
              paintWaitMs: 30000
            });
            return { count: results.length, results, image };
          } catch (error) {
            return {
              count: results.length,
              results,
              screenshotError: error instanceof Error ? error.message : String(error)
            };
          }
        }
      }
      return { count: results.length, results };
    }
    case 'take_screenshot': {
      // Wait for a running html_to_design paint on the target first — outside the export
      // queue so a slow paint can't block other exports. A large page can take a minute;
      // the server waits 120s for this call, so give up at 110s and say it's still painting.
      const painted = await awaitPaint(
        typeof params.nodeId === 'string' ? params.nodeId : figma.currentPage.selection[0]?.id,
        typeof params.paintWaitMs === 'number' ? params.paintWaitMs : undefined
      );
      const shot = await enqueueExport(() => takeScreenshot(params));
      return painted ? shot : { ...shot, stillPainting: true };
    }
    case 'export_asset':
      return enqueueExport(() => exportAssets(params));
    case 'console_logs':
      return readConsoleLogs(params);
    default:
      throw new Error(`Unknown command: ${command}`);
  }
}

// Export nodes as asset files for design-to-code: SVG for vector leaves,
// PNG for images/illustrations. Sequential by design — see enqueueExport.
const ASSET_VECTOR_TYPES = new Set(['VECTOR', 'BOOLEAN_OPERATION', 'STAR', 'POLYGON', 'LINE']);

interface ExportedAsset {
  nodeId: string;
  name: string;
  format: 'svg' | 'png' | 'mp4' | 'webm' | 'gif';
  base64: string;
  width: number;
  height: number;
}

async function exportAssets(params: Record<string, unknown>): Promise<{
  assets: ExportedAsset[];
  errors: Array<{ nodeId: string; error: string }>;
}> {
  const nodeIds = Array.isArray(params.nodeIds)
    ? params.nodeIds.filter((v): v is string => typeof v === 'string')
    : [];
  if (nodeIds.length === 0) {
    throw new Error('Pass nodeIds: the Figma node ids to export.');
  }
  if (params.format === 'mp4' || params.format === 'webm' || params.format === 'gif') {
    return exportVideo(nodeIds, params.format, params);
  }
  const requestedFormat = params.format === 'svg' || params.format === 'png' ? params.format : 'auto';
  const scale = Math.max(0.5, Math.min(4, toNumber(params.scale, 2)));
  const HARD_MAX = 4 * 1024 * 1024; // per-asset ceiling on the bridge payload

  const assets: ExportedAsset[] = [];
  const errors: Array<{ nodeId: string; error: string }> = [];
  for (const nodeId of nodeIds) {
    let temp: SceneNode | null = null;
    try {
      let node: BaseNode | null = await getNodeByIdGuarded(nodeId).catch(() => null);
      // Instance sublayers can stall or refuse to export — materialize a
      // temporary top-level copy, exported and removed inside this command.
      if ((!node || !('exportAsync' in node)) && nodeId.startsWith('I')) {
        temp = await materializeSublayer(nodeId);
        node = temp;
      }
      if (!node) {
        throw new Error(`No node with id ${nodeId}.`);
      }
      if (!('exportAsync' in node)) {
        throw new Error(`Node ${nodeId} (${node.type}) is not exportable.`);
      }
      const scene = node as SceneNode;
      const format: 'svg' | 'png' =
        requestedFormat === 'auto' ? (ASSET_VECTOR_TYPES.has(scene.type) ? 'svg' : 'png') : requestedFormat;
      let bytes =
        format === 'svg'
          ? await scene.exportAsync({ format: 'SVG' })
          : await scene.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: scale } });
      if (format === 'png' && bytes.byteLength > HARD_MAX && scale > 1) {
        bytes = await scene.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: 1 } });
      }
      if (bytes.byteLength > HARD_MAX) {
        throw new Error(
          `Export is ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB; over the 4 MB per-asset cap. Lower the scale.`
        );
      }
      const pixelScale = format === 'png' ? scale : 1;
      assets.push({
        nodeId,
        name: scene.name,
        format,
        base64: figma.base64Encode(bytes),
        width: 'width' in scene ? Math.round(scene.width * pixelScale) : 0,
        height: 'height' in scene ? Math.round(scene.height * pixelScale) : 0
      });
    } catch (error) {
      errors.push({ nodeId, error: error instanceof Error ? error.message : String(error) });
    } finally {
      try {
        temp?.remove();
      } catch {
        // temp may already be gone; never let cleanup mask the export result
      }
    }
  }
  return { assets, errors };
}

const VIDEO_SCALES = [0.5, 0.75, 1, 1.5, 2, 3, 4] as const;
const VIDEO_MAX_BYTES = 24 * 1024 * 1024; // raw bytes; ~32 MB once base64-encoded for the bridge

function nearest<T extends number>(options: ReadonlyArray<T>, value: number, fallback: T): T {
  let best = fallback;
  for (const option of options) {
    if (Math.abs(option - value) < Math.abs(best - value)) best = option;
  }
  return best;
}

// Motion export (Beta): MP4 / WebM / GIF of an animated top-level frame. Figma rejects
// anything else, so resolve each node to its enclosing top-level frame first. One video
// per call keeps the bridge payload and the encode time bounded.
async function exportVideo(
  nodeIds: string[],
  format: 'mp4' | 'webm' | 'gif',
  params: Record<string, unknown>
): Promise<{ assets: ExportedAsset[]; errors: Array<{ nodeId: string; error: string }> }> {
  const nodeId = nodeIds[0] ?? '';
  const errors: Array<{ nodeId: string; error: string }> = nodeIds
    .slice(1)
    .map((id) => ({ nodeId: id, error: 'Video export handles one frame per call; export this one separately.' }));
  try {
    const node = await getNodeByIdGuarded(nodeId);
    if (!isSceneNode(node)) {
      throw new Error(`No node with id ${nodeId}.`);
    }
    const frame = node.getTopLevelFrame() ?? (node.parent && node.parent.type === 'PAGE' ? node : undefined);
    if (!frame || !('exportAsync' in frame)) {
      throw new Error('Video export needs a top-level frame (a frame placed directly on the page) with animation.');
    }
    const scale = nearest(VIDEO_SCALES, toNumber(params.scale, 1), 1);
    const constraint: VideoExportConstraint = { type: 'SCALE', value: scale };
    const q = String(params.quality ?? '').toUpperCase();
    const quality = q === 'LOW' || q === 'MEDIUM' || q === 'HIGH' ? q : undefined;
    let settings: ExportSettingsMP4 | ExportSettingsWEBM | ExportSettingsGIF;
    if (format === 'gif') {
      settings = {
        format: 'GIF',
        constraint,
        ...(params.fps != null ? { fps: nearest([8, 12, 15, 24, 30] as const, toNumber(params.fps, 15), 15) } : {}),
        ...(params.loopCount != null
          ? { loopCount: Math.max(0, Math.min(1000, Math.floor(toNumber(params.loopCount, 0)))) }
          : {})
      };
    } else {
      settings = {
        format: format === 'mp4' ? 'MP4' : 'WEBM',
        constraint,
        ...(params.fps != null ? { fps: nearest([12, 24, 30, 60] as const, toNumber(params.fps, 30), 30) } : {}),
        ...(quality ? { quality } : {})
      };
    }
    let bytes: Uint8Array;
    try {
      bytes = await (frame as SceneNode).exportAsync(settings);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Figma could not export "${frame.name}" as ${format.toUpperCase()} (${detail}). The frame needs at least one animation (apply_animation), and video export only works in Figma Design on a recent desktop build.`
      );
    }
    if (bytes.byteLength > VIDEO_MAX_BYTES) {
      throw new Error(
        `Video is ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB; over the ${VIDEO_MAX_BYTES / 1024 / 1024} MB cap. Lower scale, fps or quality.`
      );
    }
    return {
      assets: [
        {
          nodeId: frame.id,
          name: frame.name,
          format,
          base64: figma.base64Encode(bytes),
          width: 'width' in frame ? Math.round(frame.width * scale) : 0,
          height: 'height' in frame ? Math.round(frame.height * scale) : 0
        }
      ],
      errors
    };
  } catch (error) {
    errors.unshift({ nodeId, error: error instanceof Error ? error.message : String(error) });
    return { assets: [], errors };
  }
}

// "I<instanceId>;<innerId…>" — clone the top-level instance (fresh plain ids),
// then try to isolate the requested sublayer inside the clone. Whole-instance
// export is the fallback when the sublayer can't be isolated.
async function materializeSublayer(nodeId: string): Promise<SceneNode> {
  const segments = nodeId.slice(1).split(';');
  const rootId = segments[0] ?? '';
  const suffix = segments.slice(1).join(';');
  const root = rootId ? await getNodeByIdGuarded(rootId).catch(() => null) : null;
  if (!root || root.type !== 'INSTANCE') {
    throw new Error(
      `Could not resolve instance sublayer ${nodeId}. Use instantiate_component with the component key, then export_asset on that instance.`
    );
  }
  const copy = root.clone();
  figma.currentPage.appendChild(copy);
  if (!suffix) {
    return copy;
  }
  try {
    const inner = await getNodeByIdGuarded(`I${copy.id};${suffix}`).catch(() => null);
    if (inner && isSceneNode(inner) && 'exportAsync' in inner) {
      const detached = inner.clone();
      figma.currentPage.appendChild(detached);
      copy.remove();
      return detached;
    }
  } catch {
    // sublayer isolation failed — fall through to whole-instance export
  }
  return copy;
}

// Export a node/selection/page to PNG (base64) so Claude can see the design.
async function takeScreenshot(
  params: Record<string, unknown>
): Promise<{ base64: string; mimeType: string; name: string; nodeId: string; width: number; height: number }> {
  const nodeId = typeof params.nodeId === 'string' ? params.nodeId : '';
  let target: BaseNode | null = null;
  if (nodeId) {
    target = await getNodeByIdGuarded(nodeId);
    if (!target) {
      throw new Error(`No node with id ${nodeId}.`);
    }
  } else if (figma.currentPage.selection.length > 0) {
    target = figma.currentPage.selection[0] ?? null;
  } else {
    target = figma.currentPage;
  }
  if (!target || !('exportAsync' in target)) {
    throw new Error('Nothing to screenshot. Select a node or pass a nodeId.');
  }
  const exportable = target as BaseNode & { exportAsync: SceneNode['exportAsync'] };

  const requested = toNumber(params.scale, 2);
  let scale = Math.max(0.5, Math.min(4, requested));
  const HARD_MAX = 4 * 1024 * 1024; // 4 MB ceiling on the bridge payload

  let bytes = await exportable.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: scale } });
  if (bytes.byteLength > 1.5 * 1024 * 1024 && scale > 1) {
    scale = 1;
    bytes = await exportable.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: 1 } });
  }
  if (bytes.byteLength > HARD_MAX) {
    throw new Error(
      `Screenshot is ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB; too large to send. Capture a smaller node via nodeId.`
    );
  }
  const width = 'width' in target ? Math.round((target as { width: number }).width * scale) : 0;
  const height = 'height' in target ? Math.round((target as { height: number }).height * scale) : 0;
  return {
    base64: figma.base64Encode(bytes),
    mimeType: 'image/png',
    name: target.name,
    nodeId: target.id,
    width,
    height
  };
}

// Return the captured console buffer (sandbox + forwarded UI logs).
function readConsoleLogs(params: Record<string, unknown>): {
  entries: LogEntry[];
  total: number;
} {
  const level = typeof params.level === 'string' ? params.level : '';
  const limit = Math.max(1, Math.min(LOG_BUFFER_MAX, toNumber(params.limit, 200)));
  const filtered = level ? logBuffer.filter((e) => e.level === level) : logBuffer.slice();
  const entries = filtered.slice(-limit);
  const total = filtered.length;
  if (params.clear === true) {
    logBuffer.length = 0;
  }
  return { entries, total };
}

async function handleBridgeCommand(
  id: string,
  command: string,
  params: Record<string, unknown>
): Promise<void> {
  try {
    const release = beginPluginWrite();
    let result: unknown;
    try {
      result = await runBridgeCommand(command, params);
    } finally {
      release();
    }
    if (!CURSOR_READS.test(command)) markClaudeTouched(params, result);
    if (handEdits.size > 0 && result && typeof result === 'object' && !Array.isArray(result)) {
      const n = handEdits.size;
      result = {
        ...(result as Record<string, unknown>),
        handEdits: `${n} layer${n === 1 ? '' : 's'} changed by hand since Claude last checked: call status to see what.`
      };
    }
    postToUI({ type: 'BRIDGE_RESULT', id, ok: true, result });
    if (cursorMode) {
      // A write moves the cursor to what it touched; a read only took it off the
      // canvas for a moment, so put it straight back.
      const targetId = CURSOR_READS.test(command) ? null : cursorTargetOf(result, params);
      if (targetId) {
        void moveCursorTo(targetId);
      } else {
        void restoreCursor();
      }
    }
  } catch (error) {
    postToUI({
      type: 'BRIDGE_RESULT',
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    });
    void restoreCursor();
  }
}

figma.showUI(__html__, {
  width: PANEL_SIZE.width,
  height: PANEL_SIZE.height,
  themeColors: true
});

// A cursor left behind by a crashed run, and the one on screen when we close.
sweepCursorNodes();
figma.on('close', () => sweepCursorNodes());

figma.on('selectionchange', () => {
  invalidateCache();
  void computeAndPostAnalysis();
});

// Hand edits: the designer's changes on the page they're on, minus the plugin's own. Our
// writes arrive as LOCAL changes (and a few, like a reparent, as REMOTE), so they're told
// apart by timing (anything LOCAL while a command or render runs, plus a tail for events
// Figma delivers late), by the ids Claude just named or got back, by ancestry (a frame
// painting or just painted, Claude's cursor) and by remembered ids (cursor removals).
const handEdits = new HandEditLog();
// Figma reports changes a beat late: within ~1 s when it's in the background (measured
// 0.2–0.9 s), so a 2 s tail covers that; ids Claude named or got back stay its own for 10 s
// more, for anything later still.
const PLUGIN_WRITE_TAIL_MS = 2000;
const CLAUDE_TOUCH_MS = 10000;
const claudeTouched = new Map<string, number>();
const recentPaints = new Map<string, number>();

const NODE_ID = /^I?\d+:\d+(;\d+:\d+)*$/;
function collectIds(value: unknown, into: Set<string>, depth = 0): void {
  if (into.size >= 500 || depth > 4 || value == null) return;
  if (typeof value === 'string') {
    if (NODE_ID.test(value)) into.add(value);
  } else if (Array.isArray(value)) {
    for (const v of value) collectIds(v, into, depth + 1);
  } else if (typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) collectIds(v, into, depth + 1);
  }
}

function markClaudeTouched(...values: unknown[]): void {
  const ids = new Set<string>();
  for (const v of values) collectIds(v, ids);
  const until = Date.now() + CLAUDE_TOUCH_MS;
  for (const id of ids) claudeTouched.set(id, until);
}

function isClaudeTouched(id: string, node: BaseNode | null): boolean {
  const now = Date.now();
  const until = claudeTouched.get(id);
  if (until !== undefined) {
    if (until > now) return true;
    claudeTouched.delete(id);
  }
  for (let n = node; n && n.type !== 'PAGE'; n = n.parent) {
    const paintUntil = recentPaints.get(n.id);
    if (paintUntil !== undefined && paintUntil > now) return true;
  }
  return false;
}
let pluginWrites = 0;
let pluginQuietUntil = 0;
const designTreeReleases = new Map<string, () => void>();
const ownRemovedIds = new Set<string>();

function beginPluginWrite(): () => void {
  pluginWrites += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    pluginWrites -= 1;
    pluginQuietUntil = Date.now() + PLUGIN_WRITE_TAIL_MS;
  };
}

function asPluginWrite(work: Promise<unknown>): Promise<unknown> {
  const release = beginPluginWrite();
  return work.finally(release);
}

function rememberOwnRemoval(node: SceneNode): void {
  ownRemovedIds.add(node.id);
  if ('findAll' in node) {
    for (const child of node.findAll(() => true)) ownRemovedIds.add(child.id);
  }
}

function isPluginOwned(node: BaseNode): boolean {
  for (let n: BaseNode | null = node; n && n.type !== 'PAGE'; n = n.parent) {
    if (pendingPaints.has(n.id) || isCursorLayer(n)) return true;
  }
  return false;
}

function onPageNodeChange(event: NodeChangeEvent): void {
  const ours = pluginWrites > 0 || Date.now() < pluginQuietUntil;
  const kept: HandEditChange[] = [];
  for (const change of event.nodeChanges) {
    if (change.origin === 'LOCAL' && ours) continue;
    const node = change.node;
    if ('removed' in node && node.removed) {
      if (ownRemovedIds.delete(change.id)) continue;
      if (isClaudeTouched(change.id, null)) continue;
    } else {
      try {
        if (isPluginOwned(node as SceneNode)) continue;
        if (isClaudeTouched(change.id, node as SceneNode)) continue;
      } catch {
        continue;
      }
    }
    kept.push(change as unknown as HandEditChange);
  }
  if (kept.length > 0) handEdits.record(kept);
}

let watchedPage: PageNode | null = null;
function watchCurrentPage(): void {
  try {
    watchedPage?.off('nodechange', onPageNodeChange);
  } catch {
    // page gone
  }
  watchedPage = figma.currentPage;
  watchedPage.on('nodechange', onPageNodeChange);
}
watchCurrentPage();

figma.on('currentpagechange', () => {
  watchCurrentPage();
  // A cursor stranded on this page by an earlier crashed run (ours follows us).
  try {
    for (const child of figma.currentPage.children) {
      if (isCursorLayer(child) && child !== cursorNode) {
        child.remove();
      }
    }
  } catch {
    // page not ready
  }
  invalidateCache();
  void computeAndPostAnalysis();
});

// Dev Mode: poll currentPage.focusedNode so analysis follows the developer's
// inspect focus even when no explicit selection is made. There is no dedicated
// "focusednodechange" event yet, so a low-frequency poll is the supported path.
const FOCUSED_POLL_MS = 750;
function tickFocusedNode(): void {
  try {
    if (figma.editorType !== 'dev') {
      return;
    }
    const focused = (figma.currentPage as { focusedNode?: SceneNode | null }).focusedNode;
    const focusedId = focused?.id;
    if (focusedId === lastFocusedNodeId) {
      return;
    }
    lastFocusedNodeId = focusedId;
    if (focusedId && figma.currentPage.selection.length === 0) {
      invalidateCache();
      void computeAndPostAnalysis();
    }
  } catch {
    // ignore
  }
}
setInterval(tickFocusedNode, FOCUSED_POLL_MS);

figma.ui.onmessage = (message: ToPluginMessage) => {
  if (message.type === 'UI_CONSOLE_LOG') {
    pushLog(message.entry.level, 'ui', message.entry.text);
    return;
  }

  // Per-user panel preferences (chat pairing code, last project): kept in this
  // user's plugin storage, never in the file.
  if (message.type === 'PREFS_LOAD') {
    const read = (key: string): Promise<string> =>
      figma.clientStorage
        .getAsync(key)
        .then((value) => (typeof value === 'string' ? value : ''))
        .catch(() => '');
    void Promise.all([read('chatCode'), read('lastRoot'), read('allowEdits')]).then(
      ([chatCode, lastRoot, allowEdits]) =>
        figma.ui.postMessage({ type: 'PREFS', chatCode, lastRoot, allowEdits: allowEdits === 'yes' })
    );
    return;
  }
  if (message.type === 'CHAT_CODE_SAVE') {
    void figma.clientStorage.setAsync('chatCode', message.code).catch(() => undefined);
    return;
  }
  if (message.type === 'ALLOW_EDITS_SAVE') {
    void figma.clientStorage.setAsync('allowEdits', message.allow ? 'yes' : '').catch(() => undefined);
    return;
  }
  if (message.type === 'LAST_ROOT_SAVE') {
    void figma.clientStorage.setAsync('lastRoot', message.root).catch(() => undefined);
    return;
  }

  if (message.type === 'CURSOR_MODE') {
    setCursorMode(message.on);
    return;
  }

  if (message.type === 'RESIZE') {
    // Follow the panel's content height (clamped) so the window stays compact.
    const height = Math.max(120, Math.min(720, Math.round(message.height)));
    figma.ui.resize(PANEL_SIZE.width, height);
    return;
  }

  if (message.type === 'SET_MODE') {
    activeMode = message.mode;
    void computeAndPostAnalysis();
    return;
  }

  if (message.type === 'SET_FIGMA_LINK_BASE') {
    const parsed = parseFigmaLinkBase(message.link);
    if (parsed !== fallbackLinkBase) {
      fallbackLinkBase = parsed;
      invalidateCache();
    }
    void computeAndPostAnalysis();
    return;
  }

  if (message.type === 'FOCUS_NODE') {
    void getNodeByIdGuarded(message.nodeId).then((node) => {
      if (!node || !('type' in node)) {
        return;
      }

      if (
        node.type === 'PAGE' ||
        node.type === 'DOCUMENT'
      ) {
        return;
      }

      if (!('visible' in node)) {
        return;
      }

      const sceneNode = node as SceneNode;
      figma.currentPage.selection = [sceneNode];
      figma.viewport.scrollAndZoomIntoView([sceneNode]);
    });
    return;
  }

  if (message.type === 'ADD_ANNOTATION') {
    void asPluginWrite(createAnnotationForNode(message));
    return;
  }

  if (message.type === 'EXPORT_DESIGN_MD') {
    void exportDesignMd();
    return;
  }

  if (message.type === 'EXPORT_HTML') {
    void exportHtml();
    return;
  }

  if (message.type === 'BRIDGE_COMMAND') {
    void handleBridgeCommand(message.id, message.command, message.params);
    return;
  }

  if (message.type === 'CREATE_DESIGN_TREE') {
    void createDesignTree(message);
    return;
  }

  if (message.type === 'APPLY_DESIGN_MD') {
    void asPluginWrite(applyDesignMdToFigma(message.content));
    return;
  }

  if (message.type === 'REFRESH_REQUEST') {
    invalidateCache();
    void computeAndPostAnalysis();
  }
};

void computeAndPostAnalysis();
