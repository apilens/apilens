import { llms, loader } from "fumadocs-core/source";
import { metaSchema, pageSchema } from "fumadocs-core/source/schema";
import { defineDocs } from "fumadocs-mdx/macro";
import { iconsPlugin } from "./icons";
import { openapi } from "./openapi";
import { docsRoute } from "./shared";

const docs = defineDocs({
  dir: "content",
  docs: { schema: pageSchema },
  meta: { schema: metaSchema },
});

export const source = loader(
  {
    docs: docs.toFumadocsSource(),
    openapi: await openapi.staticSource({ baseDir: "(docs)/(api)/api-reference" }),
  },
  {
    baseUrl: docsRoute,
    plugins: [iconsPlugin(), openapi.loaderPlugin()],
  },
);

export const docsLlms = llms(source, {
  renderPage: async (page) => {
    if (page.type === "openapi") {
      // One line per endpoint; the full schema would repeat the whole spec on every page.
      return `# ${page.data.title} (${page.url})\n\n${page.data.description ?? ""}`;
    }
    return `# ${page.data.title} (${page.url})\n\n${await page.data.getText("processed")}`;
  },
});
