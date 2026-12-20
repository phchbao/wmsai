import { readFileSync } from 'node:fs';

/** The one MCP Apps view (ui:// resource) shared by every tool that has a visual result. */
export const VIEW_URI = 'ui://wms/view.html';

let cachedHtml: string | undefined;

/**
 * The host renders the view in a sandboxed iframe that cannot load scripts from this server,
 * so the ext-apps runtime (a self-contained ES module) is inlined with the view code into one page.
 */
export function viewHtml(): string {
  cachedHtml ??= buildViewHtml();
  return cachedHtml;
}

function buildViewHtml(): string {
  const bundle = readFileSync(new URL(import.meta.resolve('@modelcontextprotocol/ext-apps/app-with-deps')), 'utf8');
  const exportList = /export\s*\{([^}]*)\};?\s*$/.exec(bundle);
  if (!exportList) throw new Error('Unexpected @modelcontextprotocol/ext-apps bundle format.');
  const exportsObject = exportList[1]
    .split(',')
    .map((entry) => {
      const [local, name = local] = entry.trim().split(/\s+as\s+/);
      return `${JSON.stringify(name)}: ${local}`;
    })
    .join(', ');
  // Wrapped in a function so the bundle's minified top-level names cannot clash with the view code.
  const runtime = `const { App } = await (async () => {\n${bundle.slice(0, exportList.index)}\nreturn { ${exportsObject} };\n})();`;
  const viewScript = readFileSync(new URL('./view/view.js', import.meta.url), 'utf8');
  const template = readFileSync(new URL('./view/view.html', import.meta.url), 'utf8');
  return template.replace('<!--VIEW_SCRIPT-->', () => `<script type="module">\n${runtime}\n${viewScript}\n</script>`);
}
