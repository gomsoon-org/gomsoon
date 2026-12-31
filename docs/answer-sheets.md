# HTML answer sheets

Open [the example](answer-sheet-example.html) as a local HTML file. Choose a day, add a note and type a reviewer. Click **Copy answers** and paste the preview into the chat. If clipboard access is blocked, the button selects the preview for manual copying. The file sends nothing and works offline.

Gomsoon reads the same file as data for its own answer controls. Keep the standalone copy flow for readers outside the app. Scripts, styles, event handlers, demo pages and preset answers from the file do not control Gomsoon.

## Writing a sheet

Use the example as a template. Escape text and attributes as HTML and escape `<` as `\u003c` in the JSON script. Keep these parts in sync:

- Put a title in `main > h1`. Each direct `section.q` has an ID such as `q-Q1`, a heading with a `span.id`, a `.body` and a `textarea.memo` with the question ID in `data-q`. An optional `.rec` holds a recommendation.
- For text choices, use `.options > button.option` with matching `data-q`, `data-key`, `.key`, `.label` and optional `.desc`. Omit options for a free response.
- Include one `script#sheet-data` of type `application/json`. Its array lists the questions in document order. Each entry gives the unique `id`, boolean `hasOptions` and `screens`, an ordered array of selectable screen names. Use an empty array for text questions.
- For image comparisons, replace the options block with a `ul.legend` containing one `li` per option with a `.key` and a `div` containing a `strong` label and optional `.desc`. Each `.screen[data-name]` contains a `.row` with one `.cell` per option in legend order. Include the `.key` and an inline `img` or a `.none` placeholder. A `.now img` can show the current state.
- Each selectable cell needs a `button.pick` with `data-q`, `data-key` and the zero-based `data-screen` index in the JSON array. Leave buttons out of reference screens and omit their names from the array. A single selectable screen may have an empty name.

Files are subject to the 50 MiB attachment limit. Keep the file within 100,000 opening angle brackets, including closing tags. Use at most 100 questions, 32 choices and 32 screens per question. IDs use up to 64 ASCII letters, digits, underscores or hyphens. Use unique keys of up to 64 characters per question and unique screen names of up to 256 characters. Avoid inherited object property names for IDs and keys. Embed pictures as base64 PNG, JPEG, GIF or WebP data URLs. Remote links and SVG are unsupported. A malformed or inconsistent sheet cannot supply chat controls.

## Reports with choices

A page can also stay as it is and share only its choices. Put `data-session` with a short name on `main`. Give each choice a `button` with the question ID in `data-d`, the answer in `data-o` and `aria-pressed`. The page's own script sets `aria-pressed` on a click and clears it on a second click. Question IDs follow the rules above. An answer is one line of up to 256 characters.

Gomsoon opens such a report in the side panel, or full screen on a phone. A choice goes into the chat's draft at once, and an edit in the draft changes the report. An element with the ID `reply`, the copy bar for readers outside the app, is hidden while the report is linked to a draft. Only a click by the reader counts. Scripts in the page cannot answer.

## Editing a reply

Open the assistant's link in its original chat. On this device, choices and notes update that chat's draft immediately. Select a choice again to clear it. Images open for comparison without selecting an answer. With multiple screens you can choose per screen or use the All buttons.

Edit an existing answer in the composer to update the sheet. A value outside the available options becomes a note when you leave the composer or send. A separately pasted line does not bind to a sheet. After sending, only newly edited questions enter the next draft. The original sent message does not change. A failed send leaves the draft available for retry.
