// Hand edits: what the designer changed on the current page since Claude last looked.
// The sandbox feeds every page `nodechange` batch in here, minus Claude's own writes; the
// `status` bridge command takes the log (and clears it), and other replies carry a one-line
// note while it is non-empty.

export type HandEditChange = {
  type: 'CREATE' | 'DELETE' | 'PROPERTY_CHANGE';
  id: string;
  origin: 'LOCAL' | 'REMOTE';
  node: { id: string; removed?: boolean; name?: string; type?: string; characters?: string };
  properties?: readonly string[];
};

export type HandEdit = {
  id: string;
  name?: string;
  type?: string;
  change: 'created' | 'deleted' | 'changed';
  properties?: string[];
  text?: string;
  byCollaborator?: true;
};

type Entry = {
  id: string;
  name?: string;
  type?: string;
  created: boolean;
  deleted: boolean;
  props: Set<string>;
  remote: boolean;
  text?: string;
};

// Figma's property names, folded into what a designer would call the change. Properties
// that never mean a design change (layer-panel state, our own plugin data) are dropped.
const IGNORED = new Set(['pluginData', 'expanded', 'autoRename']);
const GROUPS: Record<string, string> = {
  x: 'position', y: 'position', relativeTransform: 'position',
  width: 'size', height: 'size',
  characters: 'text', styledTextSegments: 'text',
  fills: 'fill', backgrounds: 'fill', fillStyleId: 'fill', backgroundStyleId: 'fill',
  strokes: 'stroke', strokeWeight: 'stroke', strokeAlign: 'stroke', strokeStyleId: 'stroke',
  stokeTopWeight: 'stroke', strokeBottomWeight: 'stroke', strokeLeftWeight: 'stroke', strokeRightWeight: 'stroke',
  dashPattern: 'stroke', strokeCap: 'stroke', strokeJoin: 'stroke', strokeMiterLimit: 'stroke',
  cornerRadius: 'corner radius', topLeftRadius: 'corner radius', topRightRadius: 'corner radius',
  bottomLeftRadius: 'corner radius', bottomRightRadius: 'corner radius', cornerSmoothing: 'corner radius',
  paddingLeft: 'padding', paddingTop: 'padding', paddingRight: 'padding', paddingBottom: 'padding',
  layoutMode: 'auto layout', layoutWrap: 'auto layout', itemSpacing: 'auto layout', counterAxisSpacing: 'auto layout',
  primaryAxisAlignItems: 'auto layout', counterAxisAlignItems: 'auto layout', counterAxisAlignContent: 'auto layout',
  primaryAxisSizingMode: 'auto layout', counterAxisSizingMode: 'auto layout', itemReverseZIndex: 'auto layout',
  layoutAlign: 'sizing', layoutGrow: 'sizing', layoutPositioning: 'sizing',
  minWidth: 'sizing', maxWidth: 'sizing', minHeight: 'sizing', maxHeight: 'sizing',
  fontName: 'text style', fontSize: 'text style', lineHeight: 'text style', letterSpacing: 'text style',
  textCase: 'text style', textDecoration: 'text style', textAlignHorizontal: 'text style',
  textAlignVertical: 'text style', textStyleId: 'text style', paragraphSpacing: 'text style',
  paragraphIndent: 'text style', openTypeFeatures: 'text style', leadingTrim: 'text style',
  effects: 'effects', effectStyleId: 'effects',
  parent: 'moved into another layer'
};

const MAX_TRACKED = 500;
const TEXT_SNIPPET = 80;

export class HandEditLog {
  private entries = new Map<string, Entry>();
  private overflow = 0;

  get size(): number {
    return this.entries.size + this.overflow;
  }

  record(changes: readonly HandEditChange[]): void {
    for (const change of changes) {
      let entry = this.entries.get(change.id);
      if (!entry) {
        if (change.type === 'PROPERTY_CHANGE') {
          const props = (change.properties ?? []).filter((p) => !IGNORED.has(p));
          if (props.length === 0) continue;
        }
        if (this.entries.size >= MAX_TRACKED) {
          this.overflow += 1;
          continue;
        }
        entry = { id: change.id, created: false, deleted: false, props: new Set(), remote: false };
        this.entries.set(change.id, entry);
      }
      if (change.origin === 'REMOTE') entry.remote = true;
      const node = change.node;
      if (!node.removed) {
        if (typeof node.name === 'string') entry.name = node.name;
        if (typeof node.type === 'string') entry.type = node.type;
        if (typeof node.characters === 'string') entry.text = node.characters.slice(0, TEXT_SNIPPET);
      } else if (typeof node.type === 'string' && !entry.type) {
        entry.type = node.type;
      }
      if (change.type === 'CREATE') {
        entry.created = true;
        entry.deleted = false;
      } else if (change.type === 'DELETE') {
        if (entry.created) {
          // Made and removed between two looks: nothing for Claude to know.
          this.entries.delete(change.id);
          continue;
        }
        entry.deleted = true;
      } else {
        for (const p of change.properties ?? []) {
          if (IGNORED.has(p)) continue;
          entry.props.add(GROUPS[p] ?? p);
        }
      }
    }
  }

  // The edits so far, most recent last, then an empty log.
  take(limit = 30): { count: number; edits: HandEdit[]; more?: number } {
    const all = Array.from(this.entries.values());
    const edits = all.slice(Math.max(0, all.length - limit)).map((e) => {
      const change: HandEdit['change'] = e.deleted ? 'deleted' : e.created ? 'created' : 'changed';
      const edit: HandEdit = { id: e.id, change };
      if (e.name !== undefined) edit.name = e.name;
      if (e.type !== undefined) edit.type = e.type;
      if (change === 'changed' && e.props.size > 0) edit.properties = Array.from(e.props);
      if (change !== 'deleted' && e.text !== undefined && (change === 'created' || e.props.has('text'))) {
        edit.text = e.text;
      }
      if (e.remote) edit.byCollaborator = true;
      return edit;
    });
    const count = all.length + this.overflow;
    this.entries.clear();
    this.overflow = 0;
    return count > edits.length ? { count, edits, more: count - edits.length } : { count, edits };
  }

  clear(): void {
    this.entries.clear();
    this.overflow = 0;
  }
}
