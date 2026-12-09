import { defineConfig } from "vitest/config";

// En producción, wrangler importa los .md como texto (regla "Text" en wrangler.toml).
// En las pruebas replicamos ese comportamiento con este pequeño plugin.
export default defineConfig({
  plugins: [
    {
      name: "markdown-as-text",
      transform(code: string, id: string) {
        if (id.endsWith(".md")) {
          return { code: `export default ${JSON.stringify(code)};`, map: null };
        }
        return undefined;
      },
    },
  ],
  test: {
    environment: "node",
    silent: true,
  },
});
