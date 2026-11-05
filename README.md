pi-nested-agents-md
===================

A Pi extension that loads instructions from nested AGENTS.md files in a
project's source tree. Vanilla Pi just loads the AGENTS.md from the root.


Usage
-----

Try the extension without changing Pi settings:

~~~~ sh
pi -e ./extensions/nested-agents-md/index.ts
~~~~

Install the package:

~~~~ sh
pi install /absolute/path/to/pi-nested-agents-md
~~~~


How it works
------------

For this example layout:

~~~~ text
project/
├── AGENTS.md
└── src/
    ├── AGENTS.md
    └── ui/
        ├── AGENTS.md
        └── button.ts
~~~~

When Pi runs from `project/`, reading `src/ui/button.ts` attaches
instructions from `src/AGENTS.md` and then `src/ui/AGENTS.md`. The extension
does not attach these instructions again while they remain in the session
context.

The cool thing:

 -  It loads directory instructions when the agent needs them.
 -  Attach instructions in parent-to-child directory order.
 -  Avoid repeating instructions that have alredy been added.


Design choices
--------------

 -  Use Pi's working directory as the root, not the Git root. This make this
    work without Git.
 -  Keep the extension's runtime dependencies minimal. Use TypeScript and Biome
    for development, and list the required `@earendil-works/pi-*` packages as
    peer dependencies. That's it.
