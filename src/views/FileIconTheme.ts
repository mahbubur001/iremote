import * as vscode from 'vscode';
import { readFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import type { RhIcon } from '../../webview/shared/protocol';

/** The parts of a VS Code file icon theme definition (iconThemes contribution) used here. */
interface Associations {
  file?: string;
  folder?: string;
  folderExpanded?: string;
  fileExtensions?: Record<string, string>;
  fileNames?: Record<string, string>;
  folderNames?: Record<string, string>;
  folderNamesExpanded?: Record<string, string>;
  languageIds?: Record<string, string>;
}
interface ThemeJson extends Associations {
  iconDefinitions: Record<string, { iconPath?: string; fontCharacter?: string; fontColor?: string; fontSize?: string; fontId?: string }>;
  fonts?: { id: string; src: { path: string; format?: string }[]; size?: string }[];
  hidesExplorerArrows?: boolean;
  light?: Associations;
  highContrast?: Associations;
}

/** JSON as icon themes write it: comments and trailing commas allowed. */
const parseJsonc = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    const stripped = text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m.startsWith('"') ? m : '')).replace(/,(\s*[}\]])/g, '$1');
    return JSON.parse(stripped);
  }
};

const merge = (base: Associations, over?: Associations): Associations => {
  if (!over) return base;
  const out: Associations = { ...base };
  for (const k of ['file', 'folder', 'folderExpanded'] as const) if (over[k]) out[k] = over[k];
  for (const k of ['fileExtensions', 'fileNames', 'folderNames', 'folderNamesExpanded', 'languageIds'] as const) out[k] = { ...base[k], ...over[k] };
  return out;
};

const lower = (m?: Record<string, string>) => Object.fromEntries(Object.entries(m ?? {}).map(([k, v]) => [k.toLowerCase(), v]));

/**
 * The active file icon theme (workbench.iconTheme), resolved the way the Explorer does: file name, then extension
 * (longest first), then language, then the default; folders by name. Icons go to the Remote Host webview as data
 * URIs (SVG / PNG images, or a glyph of the theme's font), so no extra resource roots are needed.
 */
export class FileIconTheme implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  /** Fires when the icon theme, the colour theme kind or the Remote Host icon setting changes. */
  readonly onDidChange = this.emitter.event;
  private readonly disposables: vscode.Disposable[] = [];
  private theme?: { json: ThemeJson; dir: string; map: Associations };
  private readonly defs = new Map<string, RhIcon | null>();
  private languageByExt = new Map<string, string>();
  private languageByName = new Map<string, string>();

  constructor() {
    this.load();
    const reload = () => {
      this.load();
      this.emitter.fire();
    };
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration(
        (e) => (e.affectsConfiguration('workbench.iconTheme') || e.affectsConfiguration('workbench.productIconTheme') || e.affectsConfiguration('iremote.remoteHost.fileIcons')) && reload(),
      ),
      vscode.window.onDidChangeActiveColorTheme(reload),
      vscode.extensions.onDidChange(reload),
    );
  }

  get active(): boolean {
    return !!this.theme;
  }

  get hidesArrows(): boolean {
    return !!this.theme?.json.hidesExplorerArrows;
  }

  private load(): void {
    this.theme = undefined;
    this.twistieDef = undefined;
    this.defs.clear();
    if (vscode.workspace.getConfiguration('iremote').get<string>('remoteHost.fileIcons', 'theme') !== 'theme') return;
    const id = vscode.workspace.getConfiguration('workbench').get<string | null>('iconTheme');
    if (!id) return;
    for (const ext of vscode.extensions.all) {
      const themes = (ext.packageJSON?.contributes?.iconThemes ?? []) as { id: string; path: string }[];
      const contribution = themes.find((t) => t.id === id);
      if (!contribution) continue;
      try {
        const file = join(ext.extensionPath, contribution.path);
        const json = parseJsonc(readFileSync(file, 'utf8')) as ThemeJson;
        const kind = vscode.window.activeColorTheme.kind;
        const light = kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight;
        const high = kind === vscode.ColorThemeKind.HighContrast || kind === vscode.ColorThemeKind.HighContrastLight;
        let map = merge(json, light ? json.light : undefined);
        if (high) map = merge(map, json.highContrast);
        map = { ...map, fileNames: lower(map.fileNames), fileExtensions: lower(map.fileExtensions), folderNames: lower(map.folderNames), folderNamesExpanded: lower(map.folderNamesExpanded) };
        this.theme = { json, dir: dirname(file), map };
      } catch {
        this.theme = undefined;
      }
      break;
    }
    if (this.theme) this.indexLanguages();
  }

  /** File extensions and names of the installed languages, for the theme's languageIds. */
  private indexLanguages(): void {
    this.languageByExt = new Map();
    this.languageByName = new Map();
    for (const ext of vscode.extensions.all) {
      for (const lang of (ext.packageJSON?.contributes?.languages ?? []) as { id: string; extensions?: string[]; filenames?: string[] }[]) {
        for (const e of lang.extensions ?? []) if (!this.languageByExt.has(e.toLowerCase())) this.languageByExt.set(e.toLowerCase(), lang.id);
        for (const n of lang.filenames ?? []) if (!this.languageByName.has(n.toLowerCase())) this.languageByName.set(n.toLowerCase(), lang.id);
      }
    }
  }

  /** The theme's icon id for a file name, or undefined (no theme). */
  fileIcon(name: string): string | undefined {
    const map = this.theme?.map;
    if (!map) return undefined;
    const n = name.toLowerCase();
    const byName = map.fileNames?.[n];
    if (byName) return byName;
    for (let i = n.indexOf('.'); i >= 0; i = n.indexOf('.', i + 1)) {
      const byExt = map.fileExtensions?.[n.slice(i + 1)];
      if (byExt) return byExt;
    }
    const lang = this.languageByName.get(n) ?? (extname(n) ? this.languageByExt.get(extname(n)) : undefined);
    return (lang && map.languageIds?.[lang]) || map.file;
  }

  /** The theme's icon id for a folder (open or closed), or undefined (the theme has no folder icons). */
  folderIcon(name: string, open: boolean): string | undefined {
    const map = this.theme?.map;
    if (!map) return undefined;
    const n = name.toLowerCase();
    return (open ? map.folderNamesExpanded?.[n] ?? map.folderExpanded : map.folderNames?.[n] ?? map.folder) || undefined;
  }

  private twistieDef?: RhIcon | null;

  /**
   * The tree arrow of the active product icon theme (its "tree-item-expanded" glyph, as VS Code's own trees use), or
   * undefined: the default codicon. File icon themes have no arrows.
   */
  twistie(): RhIcon | undefined {
    if (this.twistieDef !== undefined) return this.twistieDef ?? undefined;
    this.twistieDef = null;
    const id = vscode.workspace.getConfiguration('workbench').get<string>('productIconTheme');
    if (!id || id === 'Default') return undefined;
    for (const ext of vscode.extensions.all) {
      const themes = (ext.packageJSON?.contributes?.productIconThemes ?? []) as { id: string; path: string }[];
      const contribution = themes.find((t) => t.id === id);
      if (!contribution) continue;
      try {
        const file = join(ext.extensionPath, contribution.path);
        const json = parseJsonc(readFileSync(file, 'utf8')) as Pick<ThemeJson, 'iconDefinitions' | 'fonts'>;
        const def = json.iconDefinitions['tree-item-expanded'] ?? json.iconDefinitions['chevron-down'];
        const font = json.fonts?.find((f) => f.id === (def?.fontId ?? json.fonts?.[0]?.id));
        const src = font?.src[0];
        if (def?.fontCharacter && font && src) {
          const code = parseInt(def.fontCharacter.replace(/^\\/, ''), 16);
          this.twistieDef = {
            font: { id: `product-${font.id}`, src: `data:font/${src.format ?? 'woff'};base64,${readFileSync(join(dirname(file), src.path)).toString('base64')}` },
            char: Number.isNaN(code) ? def.fontCharacter : String.fromCodePoint(code),
          };
        }
      } catch {
        this.twistieDef = null;
      }
      break;
    }
    return this.twistieDef ?? undefined;
  }

  /** What the webview draws for an icon id: an image or a font glyph. */
  definition(id: string): RhIcon | undefined {
    if (this.defs.has(id)) return this.defs.get(id) ?? undefined;
    const theme = this.theme;
    const def = theme?.json.iconDefinitions[id];
    let out: RhIcon | null = null;
    try {
      if (theme && def?.iconPath) {
        const file = join(theme.dir, def.iconPath);
        const type = extname(file).toLowerCase() === '.svg' ? 'image/svg+xml' : `image/${extname(file).slice(1).toLowerCase() || 'png'}`;
        out = { src: `data:${type};base64,${readFileSync(file).toString('base64')}` };
      } else if (theme && def?.fontCharacter) {
        const font = theme.json.fonts?.find((f) => f.id === (def.fontId ?? theme.json.fonts?.[0]?.id));
        const src = font?.src[0];
        if (font && src) {
          const file = join(theme.dir, src.path);
          const code = parseInt(def.fontCharacter.replace(/^\\/, ''), 16);
          out = {
            font: { id: font.id, src: `data:font/${src.format ?? 'woff'};base64,${readFileSync(file).toString('base64')}` },
            char: Number.isNaN(code) ? def.fontCharacter : String.fromCodePoint(code),
            color: def.fontColor,
            size: def.fontSize ?? font.size,
          };
        }
      }
    } catch {
      out = null;
    }
    this.defs.set(id, out);
    return out ?? undefined;
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
    this.emitter.dispose();
  }
}
