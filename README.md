# Markdown OpenAI Translation

Translate Markdown files from the editor title bar with OpenAI.

## Use

1. Run `npm install`.
2. Press `F5` in VS Code to launch an extension development host.
3. Open a Markdown file.
4. Place the cursor inside the Markdown content you want to translate.
5. Click `Translate` in the top-right editor title bar.

The first translation prompts for an OpenAI API key and stores it in VS Code SecretStorage. You can also set `OPENAI_API_KEY` in the extension host environment.

Translations stream into a separate Markdown tab and refresh automatically after edits or focus changes in the source document. If the cursor is inside a `###` section, only that section is translated. If the cursor is outside a `###` section, translation starts at the focused line and stops before the next `#`, `##`, or `###` heading.

## Settings

- `markdownTranslation.targetLanguage`: target translation language. Defaults to `English`.
- `markdownTranslation.debounceMilliseconds`: delay before retranslating after Markdown edits. Defaults to `1200`.

The extension uses OpenAI's Responses API with the `gpt-5.4-nano` model.
