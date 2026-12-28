import { guides, guidePath } from "../data/guides";
import type { APIRoute } from "astro";
import { FEATURES } from "../data/features";
import { DESCRIPTION, FAQ, LATEST, REPO, SPECS } from "../data/site";

/** A plain text summary of the site for AI tools. */
export const GET: APIRoute = () =>
  new Response(
    `# Gomsoon

> ${DESCRIPTION}

Current version: ${LATEST.version} (${LATEST.date})

## Pages

- [Home](https://gomsoon.com/)
- [Features](https://gomsoon.com/features/)
- [Plugin marketplace](https://gomsoon.com/plugins/)
- [Documentation](https://gomsoon.com/docs/)
- [Download](https://gomsoon.com/download/)
- [FAQ](https://gomsoon.com/faq/)
- [Changelog](https://gomsoon.com/changelog/)
- [Source code](${REPO})

## User guides

${guides.map(g => `- [${g.title}](https://gomsoon.com${guidePath(g.slug)}): ${g.intro}`).join("\n")}

## Specs

${SPECS.map(([name, value]) => `- ${name}: ${value}`).join("\n")}

## Features

${FEATURES.map((f) => `### ${f.title}\n\n${f.text}\n\n${f.points.map((p) => `- ${p}`).join("\n")}`).join("\n\n")}

## Questions

${FAQ.map(({ q, a }) => `### ${q}\n\n${a}`).join("\n\n")}
`,
    { headers: { "content-type": "text/plain; charset=utf-8" } },
  );
