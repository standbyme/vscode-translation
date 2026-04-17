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
  status: TranslationStatus;
  targetLanguage: string;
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

  start(session: TranslationSession, targetLanguage: string): number {
    session.controller?.abort();
    session.fireTimer && clearTimeout(session.fireTimer);
    session.controller = new AbortController();
    session.content = `Translating to ${targetLanguage}...\n`;
    session.outputStarted = false;
    session.runId += 1;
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
  const debouncedTranslations = new Map<string, NodeJS.Timeout>();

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

      const apiKey = await getOpenAIKey(context, true);
      if (!apiKey) {
        return;
      }

      const targetLanguage = getTargetLanguage();
      const session = provider.getOrCreateSession(editor.document, targetLanguage);

      await showTranslationDocument(session.translationUri);
      void translateDocument(provider, session, editor.document, apiKey, targetLanguage);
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

      const sourceKey = event.document.uri.toString();
      const existingTimer = debouncedTranslations.get(sourceKey);
      if (existingTimer) {
        clearTimeout(existingTimer);
      }

      const timer = setTimeout(async () => {
        debouncedTranslations.delete(sourceKey);
        const apiKey = await getOpenAIKey(context, false);
        if (!apiKey) {
          provider.fail(session, session.runId, new Error('Set an OpenAI API key to continue live translation.'));
          return;
        }

        void translateDocument(provider, session, event.document, apiKey, getTargetLanguage());
      }, getDebounceMilliseconds());

      debouncedTranslations.set(sourceKey, timer);
    }),
    vscode.workspace.onDidCloseTextDocument((document) => {
      if (document.uri.scheme !== TRANSLATION_SCHEME) {
        return;
      }

      provider.remove(document.uri);
    }),
    {
      dispose: () => {
        for (const timer of debouncedTranslations.values()) {
          clearTimeout(timer);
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
    preserveFocus: false
  });
}

async function translateDocument(
  provider: MarkdownTranslationProvider,
  session: TranslationSession,
  sourceDocument: vscode.TextDocument,
  apiKey: string,
  targetLanguage: string
): Promise<void> {
  const runId = provider.start(session, targetLanguage);
  const status = vscode.window.setStatusBarMessage(`Translating Markdown with ${MODEL}...`);

  try {
    await streamOpenAITranslation({
      apiKey,
      markdown: sourceDocument.getText(),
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
                `Translate the user Markdown document into ${options.targetLanguage}.`,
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
