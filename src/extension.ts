import * as path from 'path';
import * as vscode from 'vscode';

const TRANSLATION_SCHEME = 'markdown-translation';
const MODEL = 'gpt-5.4-nano';
const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses';
const OPENAI_SECRET_KEY = 'markdownTranslation.openaiApiKey';

type TranslationStatus = 'idle' | 'translating' | 'complete' | 'error';

interface TranslationSession {
  readonly sourceUri: vscode.Uri;
  readonly translationUri: vscode.Uri;
  content: string;
  controller?: AbortController;
  fireTimer?: NodeJS.Timeout;
  outputStarted: boolean;
  runId: number;
  sectionAnchor?: MarkdownSectionAnchor;
  status: TranslationStatus;
  targetLanguage: string;
}

type MarkdownSectionKind = 'level3' | 'focused-range';
type TranslationRefreshReason = 'content' | 'focus';

interface MarkdownSection {
  readonly endLineExclusive: number;
  readonly headingLine: string;
  readonly kind: MarkdownSectionKind;
  readonly startLine: number;
  readonly text: string;
  readonly title: string;
}

interface MarkdownSectionAnchor {
  readonly endLineExclusive: number;
  readonly headingLine: string;
  readonly kind: MarkdownSectionKind;
  readonly startLine: number;
}

interface MarkdownHeading {
  readonly level: number;
  readonly line: number;
  readonly raw: string;
  readonly title: string;
}

interface DebouncedTranslation {
  readonly reason: TranslationRefreshReason;
  readonly section: MarkdownSection;
  readonly timer: NodeJS.Timeout;
}

class MarkdownTranslationProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<vscode.Uri>();
  private readonly sessions = new Map<string, TranslationSession>();
  private readonly sourceToTranslation = new Map<string, string>();

  readonly onDidChange = this.changeEmitter.event;

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.sessions.get(uri.toString())?.content ?? '';
  }

  getOrCreateSession(sourceDocument: vscode.TextDocument, targetLanguage: string): TranslationSession {
    const sourceKey = sourceDocument.uri.toString();
    const existingUri = this.sourceToTranslation.get(sourceKey);

    if (existingUri) {
      const existingSession = this.sessions.get(existingUri);
      if (existingSession) {
        existingSession.targetLanguage = targetLanguage;
        return existingSession;
      }
    }

    const translationUri = this.createTranslationUri(sourceDocument.uri);
    const session: TranslationSession = {
      sourceUri: sourceDocument.uri,
      translationUri,
      content: '',
      outputStarted: false,
      runId: 0,
      status: 'idle',
      targetLanguage
    };

    this.sessions.set(translationUri.toString(), session);
    this.sourceToTranslation.set(sourceKey, translationUri.toString());
    return session;
  }

  getSessionBySource(sourceUri: vscode.Uri): TranslationSession | undefined {
    const translationKey = this.sourceToTranslation.get(sourceUri.toString());
    return translationKey ? this.sessions.get(translationKey) : undefined;
  }

  getSessionByTranslation(translationUri: vscode.Uri): TranslationSession | undefined {
    return this.sessions.get(translationUri.toString());
  }

  start(session: TranslationSession, targetLanguage: string, section: MarkdownSection): number {
    session.controller?.abort();
    session.fireTimer && clearTimeout(session.fireTimer);
    session.controller = new AbortController();
    session.content = `Translating "${section.title || 'focused content'}" to ${targetLanguage}...\n`;
    session.outputStarted = false;
    session.runId += 1;
    session.sectionAnchor = {
      endLineExclusive: section.endLineExclusive,
      headingLine: section.headingLine,
      kind: section.kind,
      startLine: section.startLine
    };
    session.status = 'translating';
    session.targetLanguage = targetLanguage;
    this.fireNow(session);
    return session.runId;
  }

  append(session: TranslationSession, runId: number, delta: string): void {
    if (session.runId !== runId || session.status !== 'translating') {
      return;
    }

    if (!session.outputStarted) {
      session.content = '';
      session.outputStarted = true;
    }

    session.content += delta;
    this.fireSoon(session);
  }

  finish(session: TranslationSession, runId: number): void {
    if (session.runId !== runId) {
      return;
    }

    session.status = 'complete';
    session.controller = undefined;

    if (!session.content.trim()) {
      session.content = 'No translation was returned.\n';
    }

    this.fireNow(session);
  }

  fail(session: TranslationSession, runId: number, error: unknown): void {
    if (session.runId !== runId) {
      return;
    }

    session.status = 'error';
    session.controller = undefined;
    session.content = `Translation failed.\n\n${formatError(error)}\n`;
    this.fireNow(session);
  }

  remove(translationUri: vscode.Uri): void {
    const key = translationUri.toString();
    const session = this.sessions.get(key);

    if (!session) {
      return;
    }

    session.controller?.abort();
    session.fireTimer && clearTimeout(session.fireTimer);
    this.sessions.delete(key);
    this.sourceToTranslation.delete(session.sourceUri.toString());
  }

  dispose(): void {
    for (const session of this.sessions.values()) {
      session.controller?.abort();
      session.fireTimer && clearTimeout(session.fireTimer);
    }

    this.sessions.clear();
    this.sourceToTranslation.clear();
    this.changeEmitter.dispose();
  }

  private createTranslationUri(sourceUri: vscode.Uri): vscode.Uri {
    const baseName = sourceUri.scheme === 'file'
      ? path.basename(sourceUri.fsPath)
      : sourceUri.path.split('/').pop() || 'Untitled.md';
    const translatedName = baseName.replace(/(\.md|\.markdown|\.mdown|\.mkdn)?$/i, '.translated.md');

    return vscode.Uri.from({
      scheme: TRANSLATION_SCHEME,
      authority: 'translation',
      path: `/${translatedName}`,
      query: encodeURIComponent(sourceUri.toString())
    });
  }

  private fireSoon(session: TranslationSession): void {
    if (session.fireTimer) {
      return;
    }

    session.fireTimer = setTimeout(() => {
      session.fireTimer = undefined;
      this.fireNow(session);
    }, 75);
  }

  private fireNow(session: TranslationSession): void {
    if (session.fireTimer) {
      clearTimeout(session.fireTimer);
      session.fireTimer = undefined;
    }

    this.changeEmitter.fire(session.translationUri);
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const provider = new MarkdownTranslationProvider();
  const debouncedTranslations = new Map<string, DebouncedTranslation>();

  const scheduleTranslation = (
    document: vscode.TextDocument,
    session: TranslationSession,
    section: MarkdownSection,
    promptIfMissing: boolean,
    reason: TranslationRefreshReason
  ) => {
    const sourceKey = document.uri.toString();
    const existingTranslation = debouncedTranslations.get(sourceKey);
    if (existingTranslation) {
      clearTimeout(existingTranslation.timer);
    }

    const timer = setTimeout(async () => {
      debouncedTranslations.delete(sourceKey);
      const apiKey = await getOpenAIKey(context, promptIfMissing);
      if (!apiKey) {
        if (!promptIfMissing) {
          provider.fail(session, session.runId, new Error('Set an OpenAI API key to continue live translation.'));
        }

        return;
      }

      void translateSection(provider, session, section, apiKey, getTargetLanguage());
    }, promptIfMissing ? 0 : getDebounceMilliseconds());

    debouncedTranslations.set(sourceKey, {
      reason,
      section,
      timer
    });
  };

  const clearPendingFocusTranslation = (document: vscode.TextDocument) => {
    const sourceKey = document.uri.toString();
    const existingTranslation = debouncedTranslations.get(sourceKey);
    if (existingTranslation?.reason !== 'focus') {
      return;
    }

    clearTimeout(existingTranslation.timer);
    debouncedTranslations.delete(sourceKey);
  };

  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(TRANSLATION_SCHEME, provider),
    provider
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownTranslation.translate', async () => {
      const editor = vscode.window.activeTextEditor;

      if (!editor || editor.document.languageId !== 'markdown') {
        void vscode.window.showInformationMessage('Open a Markdown file before translating.');
        return;
      }

      const section = findFocusedMarkdownSection(editor.document, editor.selection.active);
      if (!section) {
        void vscode.window.showInformationMessage('Place the cursor inside Markdown content before translating.');
        return;
      }

      const apiKey = await getOpenAIKey(context, true);
      if (!apiKey) {
        return;
      }

      const targetLanguage = getTargetLanguage();
      const session = provider.getOrCreateSession(editor.document, targetLanguage);

      await showTranslationDocument(session.translationUri);
      void translateSection(provider, session, section, apiKey, targetLanguage);
    }),
    vscode.commands.registerCommand('markdownTranslation.setOpenAIKey', async () => {
      const key = await promptForOpenAIKey();
      if (!key) {
        return;
      }

      await context.secrets.store(OPENAI_SECRET_KEY, key);
      void vscode.window.showInformationMessage('OpenAI API key saved.');
    }),
    vscode.commands.registerCommand('markdownTranslation.clearOpenAIKey', async () => {
      await context.secrets.delete(OPENAI_SECRET_KEY);
      void vscode.window.showInformationMessage('OpenAI API key cleared.');
    }),
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document.languageId !== 'markdown') {
        return;
      }

      const session = provider.getSessionBySource(event.document.uri);
      if (!session) {
        return;
      }

      const section = findSectionForRetranslation(event.document, session);
      if (!section) {
        provider.fail(session, session.runId, new Error('The focused Markdown content could not be found.'));
        return;
      }

      scheduleTranslation(event.document, session, section, false, 'content');
    }),
    vscode.window.onDidChangeTextEditorSelection((event) => {
      if (event.textEditor.document.languageId !== 'markdown' || event.textEditor.document.uri.scheme === TRANSLATION_SCHEME) {
        return;
      }

      const session = provider.getSessionBySource(event.textEditor.document.uri);
      if (!session) {
        return;
      }

      const section = findFocusedMarkdownSection(event.textEditor.document, event.selections[0].active);
      if (!section || isSameMarkdownSection(session.sectionAnchor, section)) {
        clearPendingFocusTranslation(event.textEditor.document);
        return;
      }

      scheduleTranslation(event.textEditor.document, session, section, false, 'focus');
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (!editor || editor.document.languageId !== 'markdown' || editor.document.uri.scheme === TRANSLATION_SCHEME) {
        return;
      }

      const session = provider.getSessionBySource(editor.document.uri);
      if (!session) {
        return;
      }

      const section = findFocusedMarkdownSection(editor.document, editor.selection.active);
      if (!section || isSameMarkdownSection(session.sectionAnchor, section)) {
        clearPendingFocusTranslation(editor.document);
        return;
      }

      scheduleTranslation(editor.document, session, section, false, 'focus');
    }),
    vscode.workspace.onDidCloseTextDocument((document) => {
      if (document.uri.scheme !== TRANSLATION_SCHEME) {
        return;
      }

      provider.remove(document.uri);
    }),
    {
      dispose: () => {
        for (const translation of debouncedTranslations.values()) {
          clearTimeout(translation.timer);
        }

        debouncedTranslations.clear();
      }
    }
  );
}

export function deactivate(): void {
  // All resources are owned by context subscriptions.
}

async function showTranslationDocument(uri: vscode.Uri): Promise<void> {
  const document = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(document, {
    preview: false,
    viewColumn: vscode.ViewColumn.Beside,
    preserveFocus: true
  });
}

async function translateSection(
  provider: MarkdownTranslationProvider,
  session: TranslationSession,
  section: MarkdownSection,
  apiKey: string,
  targetLanguage: string
): Promise<void> {
  const runId = provider.start(session, targetLanguage, section);
  const status = vscode.window.setStatusBarMessage(`Translating Markdown section with ${MODEL}...`);

  try {
    await streamOpenAITranslation({
      apiKey,
      markdown: section.text,
      targetLanguage,
      signal: session.controller?.signal,
      onDelta: (delta) => provider.append(session, runId, delta)
    });

    provider.finish(session, runId);
  } catch (error) {
    if (isAbortError(error)) {
      return;
    }

    provider.fail(session, runId, error);
    void vscode.window.showErrorMessage(`Markdown translation failed: ${formatError(error)}`);
  } finally {
    status.dispose();
  }
}

async function streamOpenAITranslation(options: {
  apiKey: string;
  markdown: string;
  targetLanguage: string;
  signal?: AbortSignal;
  onDelta: (delta: string) => void;
}): Promise<void> {
  const response = await fetch(OPENAI_RESPONSES_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${options.apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: MODEL,
      input: [
        {
          role: 'developer',
          content: [
            {
              type: 'input_text',
              text: [
                'You are a precise Markdown translator.',
                `Translate the user Markdown section into ${options.targetLanguage}.`,
                'Preserve Markdown structure, front matter, headings, tables, links, images, HTML, math, block quotes, footnotes, and list nesting.',
                'Do not translate fenced code block contents, inline code, URLs, file paths, identifiers, placeholders, or metadata keys.',
                'Return only the translated Markdown with no commentary.'
              ].join(' ')
            }
          ]
        },
        {
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: options.markdown
            }
          ]
        }
      ],
      stream: true
    }),
    signal: options.signal
  });

  if (!response.ok) {
    throw new Error(await readOpenAIError(response));
  }

  if (!response.body) {
    throw new Error('The OpenAI response did not include a stream.');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { value, done } = await reader.read();

    if (done) {
      break;
    }

    buffer += decoder.decode(value, { stream: true });
    buffer = consumeSseEvents(buffer, options.onDelta);
  }

  buffer += decoder.decode();
  consumeSseEvents(buffer, options.onDelta, true);
}

function findSectionForRetranslation(document: vscode.TextDocument, session: TranslationSession): MarkdownSection | undefined {
  const activeEditor = vscode.window.activeTextEditor;
  if (activeEditor?.document.uri.toString() === document.uri.toString()) {
    return findFocusedMarkdownSection(document, activeEditor.selection.active);
  }

  return session.sectionAnchor ? findSectionByAnchor(document, session.sectionAnchor) : undefined;
}

function findFocusedMarkdownSection(document: vscode.TextDocument, focus: vscode.Position): MarkdownSection | undefined {
  const headings = collectMarkdownHeadings(document);
  const level3Section = findFocusedLevel3Section(document, headings, focus);

  if (level3Section) {
    return level3Section;
  }

  return createFocusedRangeSection(document, headings, focus);
}

function findFocusedLevel3Section(
  document: vscode.TextDocument,
  headings: MarkdownHeading[],
  focus: vscode.Position
): MarkdownSection | undefined {
  for (const heading of headings) {
    if (heading.level !== 3) {
      continue;
    }

    const endLineExclusive = findSectionEndLine(document, headings, heading);
    if (focus.line >= heading.line && focus.line < endLineExclusive) {
      return createMarkdownSection(document, heading, endLineExclusive);
    }
  }

  return undefined;
}

function findSectionByAnchor(document: vscode.TextDocument, anchor: MarkdownSectionAnchor): MarkdownSection | undefined {
  if (anchor.kind === 'focused-range') {
    const fallbackLine = Math.min(anchor.startLine, Math.max(document.lineCount - 1, 0));
    return findFocusedMarkdownSection(document, new vscode.Position(fallbackLine, 0));
  }

  const headings = collectMarkdownHeadings(document);

  const exactLine = headings.find((heading) =>
    heading.level === 3 &&
    heading.line === anchor.startLine &&
    heading.raw === anchor.headingLine
  );
  if (exactLine) {
    return createMarkdownSection(document, exactLine, findSectionEndLine(document, headings, exactLine));
  }

  const sameLine = headings.find((heading) =>
    heading.level === 3 &&
    heading.line === anchor.startLine
  );
  if (sameLine) {
    return createMarkdownSection(document, sameLine, findSectionEndLine(document, headings, sameLine));
  }

  const sameHeading = headings.find((heading) =>
    heading.level === 3 &&
    heading.raw === anchor.headingLine
  );
  if (sameHeading) {
    return createMarkdownSection(document, sameHeading, findSectionEndLine(document, headings, sameHeading));
  }

  const fallbackLine = Math.min(anchor.startLine, Math.max(document.lineCount - 1, 0));
  return findFocusedMarkdownSection(document, new vscode.Position(fallbackLine, 0));
}

function isSameMarkdownSection(anchor: MarkdownSectionAnchor | undefined, section: MarkdownSection): boolean {
  return !!anchor &&
    anchor.kind === section.kind &&
    anchor.startLine === section.startLine &&
    anchor.endLineExclusive === section.endLineExclusive &&
    anchor.headingLine === section.headingLine;
}

function collectMarkdownHeadings(document: vscode.TextDocument): MarkdownHeading[] {
  const headings: MarkdownHeading[] = [];
  let fence: Fence | undefined;

  for (let line = 0; line < document.lineCount; line += 1) {
    const text = document.lineAt(line).text;
    const fenceMarker = getFenceMarker(text);

    if (fenceMarker) {
      if (!fence) {
        fence = fenceMarker;
    } else if (fenceMarker.canClose && fenceMarker.marker === fence.marker && fenceMarker.length >= fence.length) {
      fence = undefined;
    }

      continue;
    }

    if (fence) {
      continue;
    }

    const heading = parseAtxHeading(text, line);
    if (heading) {
      headings.push(heading);
    }
  }

  return headings;
}

function findSectionEndLine(document: vscode.TextDocument, headings: MarkdownHeading[], sectionStart: MarkdownHeading): number {
  const nextPeerOrParent = headings.find((heading) =>
    heading.line > sectionStart.line &&
    heading.level <= sectionStart.level
  );

  return nextPeerOrParent?.line ?? document.lineCount;
}

function createMarkdownSection(document: vscode.TextDocument, heading: MarkdownHeading, endLineExclusive: number): MarkdownSection {
  const text = getDocumentTextForLineRange(document, heading.line, endLineExclusive);

  return {
    endLineExclusive,
    headingLine: heading.raw,
    kind: 'level3',
    startLine: heading.line,
    text,
    title: heading.title
  };
}

function createFocusedRangeSection(
  document: vscode.TextDocument,
  headings: MarkdownHeading[],
  focus: vscode.Position
): MarkdownSection | undefined {
  if (document.lineCount === 0) {
    return undefined;
  }

  const startLine = Math.min(focus.line, Math.max(document.lineCount - 1, 0));
  const nextHeading = headings.find((heading) =>
    heading.line > startLine &&
    heading.level <= 3
  );
  const endLineExclusive = nextHeading?.line ?? document.lineCount;
  const text = getDocumentTextForLineRange(document, startLine, endLineExclusive);
  const headingLine = document.lineAt(startLine).text;

  return {
    endLineExclusive,
    headingLine,
    kind: 'focused-range',
    startLine,
    text,
    title: `line ${startLine + 1}`
  };
}

function getDocumentTextForLineRange(document: vscode.TextDocument, startLine: number, endLineExclusive: number): string {
  const lines: string[] = [];

  for (let line = startLine; line < endLineExclusive; line += 1) {
    lines.push(document.lineAt(line).text);
  }

  return lines.join(document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n');
}

function parseAtxHeading(text: string, line: number): MarkdownHeading | undefined {
  const match = text.match(/^ {0,3}(#{1,6})(?!#)(?:\s+|$)(.*)$/);
  if (!match) {
    return undefined;
  }

  return {
    level: match[1].length,
    line,
    raw: text,
    title: match[2].replace(/\s+#+\s*$/, '').trim()
  };
}

interface Fence {
  readonly canClose: boolean;
  readonly length: number;
  readonly marker: '`' | '~';
}

function getFenceMarker(text: string): Fence | undefined {
  const match = text.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if (!match) {
    return undefined;
  }

  const marker = match[1].startsWith('`') ? '`' : '~';

  return {
    canClose: match[2].trim().length === 0,
    length: match[1].length,
    marker
  };
}

function consumeSseEvents(buffer: string, onDelta: (delta: string) => void, flush = false): string {
  const eventBlocks = buffer.split(/\r?\n\r?\n/);
  const pending = flush ? '' : eventBlocks.pop() ?? '';

  for (const block of eventBlocks) {
    handleSseEvent(block, onDelta);
  }

  return pending;
}

function handleSseEvent(block: string, onDelta: (delta: string) => void): void {
  const dataLines: string[] = [];

  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  }

  const data = dataLines.join('\n').trim();
  if (!data || data === '[DONE]') {
    return;
  }

  let event: unknown;
  try {
    event = JSON.parse(data);
  } catch {
    return;
  }

  if (!isRecord(event)) {
    return;
  }

  if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
    onDelta(event.delta);
    return;
  }

  if (event.type === 'error') {
    const message = isRecord(event.error) && typeof event.error.message === 'string'
      ? event.error.message
      : 'The OpenAI stream returned an error.';
    throw new Error(message);
  }

  if (event.type === 'response.failed') {
    const response = isRecord(event.response) ? event.response : undefined;
    const error = response && isRecord(response.error) ? response.error : undefined;
    const message = error && typeof error.message === 'string'
      ? error.message
      : 'The OpenAI response failed.';
    throw new Error(message);
  }
}

async function readOpenAIError(response: Response): Promise<string> {
  const fallback = `OpenAI request failed with HTTP ${response.status}.`;

  try {
    const body = await response.json() as unknown;
    if (isRecord(body) && isRecord(body.error) && typeof body.error.message === 'string') {
      return body.error.message;
    }
  } catch {
    try {
      const text = await response.text();
      return text.trim() || fallback;
    } catch {
      return fallback;
    }
  }

  return fallback;
}

async function getOpenAIKey(context: vscode.ExtensionContext, promptIfMissing: boolean): Promise<string | undefined> {
  const savedKey = (await context.secrets.get(OPENAI_SECRET_KEY))?.trim();
  if (savedKey) {
    return savedKey;
  }

  const envKey = process.env.OPENAI_API_KEY?.trim();
  if (envKey) {
    return envKey;
  }

  if (!promptIfMissing) {
    return undefined;
  }

  const promptedKey = await promptForOpenAIKey();
  if (!promptedKey) {
    return undefined;
  }

  await context.secrets.store(OPENAI_SECRET_KEY, promptedKey);
  return promptedKey;
}

async function promptForOpenAIKey(): Promise<string | undefined> {
  const key = await vscode.window.showInputBox({
    prompt: 'Enter your OpenAI API key',
    password: true,
    ignoreFocusOut: true,
    placeHolder: 'sk-...'
  });

  return key?.trim() || undefined;
}

function getTargetLanguage(): string {
  return vscode.workspace
    .getConfiguration('markdownTranslation')
    .get<string>('targetLanguage', 'English')
    .trim() || 'English';
}

function getDebounceMilliseconds(): number {
  return vscode.workspace
    .getConfiguration('markdownTranslation')
    .get<number>('debounceMilliseconds', 1200);
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

function formatError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
