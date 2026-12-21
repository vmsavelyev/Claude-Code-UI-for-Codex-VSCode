'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const { spawnSync } = require('child_process');
const compatibility = require('./native-compatibility.json');
const webPatches = require('./native-web-patches.json');

const SUPPORTED_VERSION = compatibility.version;
const EDITOR = 'out/extension.js';
const WEBVIEW = 'webview/assets/async/823266.ce3fb7140c.js';
const COMPOSER = 'webview/assets/async/900418.76aeba374d.js';
const COMPOSER_CONTENT = 'webview/assets/async/752753.f04e15fa57.js';
const MANIFEST = 'package.json';
const PATCH_MARKER = 'codex_ui_patch_v2';
const PLAN_SHORTCUT_META = 'codex-history-plan-shortcut';
const SHADOWROCKET_META = 'codex-history-shadowrocket';
const SHADOWROCKET_CHECK = 'codex-history-shadowrocket-check';
const SHADOWROCKET_RESULT = 'codex-history-shadowrocket-result';
const SHADOWROCKET_STATUS_ERROR = 'Не удалось проверить статус ShadowRocket. Запрос не отправлен';

function sha256(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function replaceOnce(source, fragment, replacement, label) {
  const index = source.indexOf(fragment);
  if (index === -1 || source.indexOf(fragment, index + 1) !== -1) {
    throw new Error(`Ожидалось одно вхождение «${label}». Патч остановлен без изменений.`);
  }
  return source.slice(0, index) + replacement + source.slice(index + fragment.length);
}

function codexUiEnabled() {
  return Ct.workspace.getConfiguration('codexHistory').get('enabled', true)
    && Ct.extensions.getExtension('slava-local.codex-history-ui') != null;
}

function isCodexUiThreadId(threadId) {
  return typeof threadId === 'string' && /^[a-zA-Z0-9_-]+$/.test(threadId);
}

function publishNativeActivity(message) {
  if (message.method === 'thread/name/updated') {
    const { threadId, threadName } = message.params || {};
    if (isCodexUiThreadId(threadId) && typeof threadName === 'string') {
      process.emit('slava.codex.threadMetadata.v1', { threadId, threadName });
    }
    return;
  }
  if (message.method === 'thread/started') {
    process.emit('slava.codex.threadMetadata.v1');
    return;
  }
  if (message.method !== 'thread/status/changed') return;
  const { threadId, status } = message.params || {};
  if (!isCodexUiThreadId(threadId) || !['active', 'idle', 'notLoaded', 'systemError'].includes(status?.type)) return;
  const safeStatus = { type: status.type };
  if (status.type === 'active') {
    safeStatus.activeFlags = Array.isArray(status.activeFlags)
      ? status.activeFlags.filter((flag) => flag === 'waitingOnApproval' || flag === 'waitingOnUserInput') : [];
  }
  const key = Symbol.for('slava.codex.threadStatus.v1');
  const snapshot = process[key] || (process[key] = new Map());
  snapshot.set(threadId, safeStatus);
  process.emit('slava.codex.threadStatus.v1', { threadId, status: safeStatus });
}

async function resolveCodexUiEditor(provider, document, panel, token) {
  const route = lU(document.uri);
  if (route == null) throw new Error('Invalid Codex conversation URI.');
  const companion = Ct.extensions.getExtension('slava-local.codex-history-ui');
  const companionApi = await companion?.activate();
  if (token.isCancellationRequested) return;

  const uri = document.uri.toString();
  const tabKey = 'slava.codex.tabThreads.v1';
  const titleKey = 'slava.codex.threadTitle.v1';
  const canBind = document.uri.path === '/extension/panel/new'
    && new URLSearchParams(document.uri.query).has('codexUiTab');
  const savedId = canBind ? process[Symbol.for(tabKey)]?.get(uri) : null;
  const restoredId = isCodexUiThreadId(savedId) ? savedId : null;
  const threadId = route.conversationId ?? restoredId;

  panel.title = Gdt();
  panel.iconPath = {
    light: Ct.Uri.joinPath(provider.extensionUri, 'resources', 'blossom-black.svg'),
    dark: Ct.Uri.joinPath(provider.extensionUri, 'resources', 'blossom-white.svg'),
  };
  const entry = {
    isChat: true,
    ready: false,
    pendingMessages: [],
    initialRoute: restoredId ? `/local/${restoredId}` : route.path,
    codexUiUri: canBind ? uri : null,
    codexUiThreadId: threadId,
    titleProvider: companionApi?.threadTitles,
  };
  provider.editorPanels.set(panel, entry);
  provider.registerOnDidDisposeForWebviewPanel(panel, threadId);

  const updateTitle = ({ threadId: id, title }) => {
    if (entry.codexUiThreadId === id && provider.isPanelAlive(panel)) panel.title = Gdt(title);
  };
  process.on(titleKey, updateTitle);
  panel.onDidDispose(() => process.off(titleKey, updateTitle));
  loadCodexUiTitle(panel, entry);

  await provider.initializeWebview(panel);
  if (threadId == null || token.isCancellationRequested || !provider.isPanelAlive(panel)) return;
  provider.codexMcpConnection.getConversationSummary(threadId).then(({ summary }) => {
    if (token.isCancellationRequested || !provider.isPanelAlive(panel)) return;
    const savedTitle = entry.titleProvider?.get(threadId);
    const title = savedTitle ?? summary.preview;
    if (!savedTitle && title) panel.title = Gdt(title);
    provider.chatSessionItemProvider?.registerPendingConversation({
      conversationId: threadId,
      resource: document.uri,
      label: title ?? undefined,
      modelProvider: summary.modelProvider,
    }, { markInProgress: false, onlyIfMissing: true });
  }).catch(() => provider.logger.warning('Codex History UI could not load the native conversation summary', {
    safe: { patch: 'codex_ui_patch_v2' }, sensitive: {},
  }));
}

function loadCodexUiTitle(panel, entry) {
  const { codexUiThreadId, titleProvider } = entry;
  if (codexUiThreadId == null || !titleProvider) return;
  const cachedTitle = titleProvider.get(codexUiThreadId);
  if (cachedTitle) panel.title = Gdt(cachedTitle);
  void titleProvider.load(codexUiThreadId);
}

function bindCodexUiThread(provider, webview, threadId) {
  if (!isCodexUiThreadId(threadId)) return;
  const panel = provider.findPanelByWebview(webview);
  const entry = provider.editorPanels.get(panel);
  if (!entry?.codexUiUri || entry.codexUiThreadId != null || !provider.isPanelAlive(panel)) return;
  entry.codexUiThreadId = threadId;
  entry.initialRoute = `/local/${threadId}`;
  loadCodexUiTitle(panel, entry);
  process.emit('slava.codex.tabThreads.v1', { uri: entry.codexUiUri, threadId });
}

function warnOnSlowRenderer(webview, monitor, role, version, details) {
  this.logger.warning('Webview renderer is still loading', {
    safe: { stage: 'renderer', reason: 'renderer_ready_slow', role, extensionVersion: version, ...details },
    sensitive: {},
  });
  let timer = null;
  let retried = false;
  const cancel = () => {
    if (timer != null) clearTimeout(timer);
    timer = null;
  };
  const retry = () => {
    cancel();
    if (retried || monitor.receivedWebviewMessage || monitor.disposed) return;
    retried = true;
    // VS Code ignores assignments of identical HTML.
    webview.html += '<!-- codex_ui_retry -->';
  };
  Ct.window.showWarningMessage('Codex загружается дольше 30 секунд.', 'Повторить загрузку')
    .then((choice) => { if (choice === 'Повторить загрузку') retry(); });
  timer = setTimeout(retry, 30000);
  return cancel;
}

const editorTitleHelpers = [publishNativeActivity, resolveCodexUiEditor, loadCodexUiTitle, bindCodexUiThread]
  .map((helper) => helper.toString()).join('\n');

function transformExtension(source) {
  const helpers = [codexUiEnabled, isCodexUiThreadId, editorTitleHelpers, warnOnSlowRenderer].join('\n');
  let patched = replaceOnce(source, 'function Gdt(e){', `/* ${PATCH_MARKER} */\n${helpers}\nfunction Gdt(e){`, 'вспомогательные функции редактора');
  patched = replaceOnce(patched, 'async resolveCustomEditor(t,r,n){let o=lU(t.uri);',
    'async resolveCustomEditor(t,r,n){if(codexUiEnabled())return resolveCodexUiEditor(this,t,r,n);let o=lU(t.uri);',
    'открытие редактора и восстановление вкладки');
  patched = replaceOnce(patched, 'async ensureRestoredConversationTabsResolved(){for(',
    'async ensureRestoredConversationTabsResolved(){if(codexUiEnabled())return;for(',
    'порядок восстановления вкладок');
  patched = replaceOnce(patched, 'async createNewPanel(){let t=uU("/extension/panel/new")',
    'async createNewPanel(){if(codexUiEnabled())return Ct.commands.executeCommand("codexHistory.newChat");let t=uU("/extension/panel/new")',
    'штатная команда New Codex Agent');
  patched = replaceOnce(patched, 'registerCommand(hOr,async()=>{await ma(),j.triggerNewChatViaWebview()})',
    'registerCommand(hOr,async()=>{if(codexUiEnabled())return Pr.commands.executeCommand("codexHistory.newChat");await ma(),j.triggerNewChatViaWebview()})',
    'штатная команда New Chat');
  patched = replaceOnce(patched, 'async handleMessage(t,r){if(!Llt(r))switch(r.type){case"persisted-atom-sync-request":',
    'async handleMessage(t,r){if(r.type==="codex-history-local-thread"){bindCodexUiThread(this,t,r.threadId);return}if(!Llt(r))switch(r.type){case"persisted-atom-sync-request":',
    'связь созданного чата с вкладкой');
  patched = replaceOnce(patched, 'if(this.isMcpNotificationMessage(t)){let{method:n,params:o}=t;if(this.requestUserInputAutoResolutionCoordinator',
    'if(this.isMcpNotificationMessage(t)){try{publishNativeActivity(t)}catch{}let{method:n,params:o}=t;if(this.requestUserInputAutoResolutionCoordinator',
    'события состояния и названия из основного процесса');
  patched = replaceOnce(patched, 'let s=new Tj(l=>{this.logger.error("Webview renderer did not become ready"',
    'let cancelCodexUiRetry=null,s=new Tj(l=>{if(!o&&codexUiEnabled()){cancelCodexUiRetry=warnOnSlowRenderer.call(this,r,s,"panel",this.extensionVersion,l);return}this.logger.error("Webview renderer did not become ready"',
    'ограниченный повтор медленной загрузки редактора');
  patched = replaceOnce(patched, 'let a=r.onDidReceiveMessage(l=>{if(s.markMessageReceived(),l.type===',
    'let a=r.onDidReceiveMessage(l=>{if(s.markMessageReceived(),cancelCodexUiRetry?.(),l.type===',
    'отмена повтора после ответа редактора');
  patched = replaceOnce(patched, 'this.subscriptions.push(a,n(()=>{s.dispose(),this.chunkedMessageSender.dispose(r)}))',
    'this.subscriptions.push(a,n(()=>{cancelCodexUiRetry?.(),s.dispose(),this.chunkedMessageSender.dispose(r)}))',
    'отмена повтора при закрытии редактора');
  return transformVpnExtension(addPlanShortcutMeta(patched));
}

function addPlanShortcutMeta(source) {
  const fragment = 'if(n){let o=this.initialRouteMetaTag(n);o!=null&&r.push(o)}';
  const meta = `;if(Object.hasOwn(this.editorPanels.get(n)??{},"codexUiThreadId"))r.push('<meta name="${PLAN_SHORTCUT_META}">')`;
  return replaceOnce(source, fragment, `${fragment.slice(0, -1)}${meta}}`, 'маркер хоткея во вкладке адаптации');
}

function shadowrocketStatus(output) {
  const [header, ...services] = output.trim().split(/\r?\n/);
  if (!header.startsWith('Available network connection services in the current set')) return 'unknown';
  const provider = /\[VPN:com\.liguangming\.Shadowrocket\]\s*$/;
  const statuses = services.filter((line) => provider.test(line))
    .map((line) => /^\s*\*?\s*\(([^)]+)\)/.exec(line)?.[1]);
  if (statuses.includes('Connected')) return 'connected';
  if (statuses.some((status) => !['Disconnected', 'Connecting', 'Disconnecting', 'Reasserting', 'Invalid'].includes(status))) {
    return 'unknown';
  }
  return 'disconnected';
}

async function handleShadowrocketCheck(provider, webview, requestId) {
  if (process.platform !== 'darwin' || !Number.isSafeInteger(requestId) || requestId < 1) return;
  const panel = provider.findPanelByWebview(webview);
  if (!Object.hasOwn(provider.editorPanels.get(panel) ?? {}, 'codexUiThreadId')) return;

  const status = await new Promise((resolve) => {
    require('node:child_process').execFile('/usr/sbin/scutil', ['--nc', 'list'], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      timeout: 2000,
    }, (error, output) => resolve(error ? 'unknown' : shadowrocketStatus(output)));
  });
  if (!provider.isPanelAlive(panel)) return;
  provider.postMessageToWebview(webview, { type: SHADOWROCKET_RESULT, requestId, status });
  if (status !== 'connected') {
    void Ct.window.showWarningMessage(status === 'disconnected'
      ? 'VPN ShadowRocket не включен, поэтому запрос не отправлен'
      : SHADOWROCKET_STATUS_ERROR);
  }
}

function transformVpnExtension(source) {
  const helpers = [
    `const SHADOWROCKET_RESULT = ${JSON.stringify(SHADOWROCKET_RESULT)};`,
    `const SHADOWROCKET_STATUS_ERROR = ${JSON.stringify(SHADOWROCKET_STATUS_ERROR)};`,
    shadowrocketStatus.toString(),
    handleShadowrocketCheck.toString(),
  ].join('\n');
  let patched = replaceOnce(source, 'function Gdt(e){', `${helpers}\nfunction Gdt(e){`, 'проверка состояния Shadowrocket');
  const nativeMessage = 'async handleMessage(t,r){if(r.type==="codex-history-local-thread")';
  patched = replaceOnce(patched, nativeMessage, nativeMessage.replace('if(r.type==="codex-history-local-thread")',
    `if(r.type==="${SHADOWROCKET_CHECK}"){await handleShadowrocketCheck(this,t,r.requestId);return}if(r.type==="codex-history-local-thread")`),
  'запрос проверки Shadowrocket');
  const planMeta = `r.push('<meta name="${PLAN_SHORTCUT_META}">')`;
  return replaceOnce(patched, planMeta, `{${planMeta};if(process.platform==="darwin")r.push('<meta name="${SHADOWROCKET_META}">')}`,
    'маркер проверки Shadowrocket во вкладке адаптации');
}

function transformWebPatch(source, relative) {
  return webPatches[relative].reduce((result, [original, replacement], index) =>
    replaceOnce(result, original, replacement, `${relative}: ${index + 1}`), source);
}

function transformManifest(source) {
  let patched = source;
  for (const [id, when] of [
    ['chatgpt.sidebarView', 'chatgpt.doesNotSupportSecondarySidebar'],
    ['chatgpt.sidebarSecondaryView', '!chatgpt.doesNotSupportSecondarySidebar'],
  ]) {
    const view = `"id": "${id}",\n\t\t\t\t\t"type": "webview",\n\t\t\t\t\t"name": "Codex",\n\t\t\t\t\t"when": "${when}"`;
    patched = replaceOnce(patched, view, view.replace(`"${when}"`, `"(${when}) && !config.codexHistory.enabled"`), id);
  }
  JSON.parse(patched);
  return patched;
}

function readNativeFiles(extensionDir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, MANIFEST), 'utf8'));
  if (manifest.name !== 'chatgpt' || manifest.publisher !== 'openai') {
    throw new Error('Выбранный каталог не является расширением openai.chatgpt.');
  }
  if (manifest.version !== SUPPORTED_VERSION) {
    throw new Error(`Установлен Codex ${manifest.version}; комплект проверен с ${SUPPORTED_VERSION}. Нужна адаптация патча к новой версии. Файлы не изменены.`);
  }
  const relatives = [EDITOR, WEBVIEW, COMPOSER, MANIFEST, COMPOSER_CONTENT];
  return relatives.map((relative) => {
    const file = path.join(extensionDir, relative);
    const original = fs.readFileSync(file);
    const checksum = sha256(original);
    const accepted = compatibility.files[relative];
    if (checksum !== accepted.original && checksum !== accepted.patched) {
      throw new Error(`Контрольная сумма ${relative} не совпала с поддерживаемой сборкой Codex. Файлы не изменены.`);
    }
    return { relative, file, original, alreadyPatched: checksum === accepted.patched };
  });
}

function preparePatch(extensionDir) {
  const transforms = {
    [EDITOR]: transformExtension,
    [WEBVIEW]: (source) => transformWebPatch(source, WEBVIEW),
    [COMPOSER]: (source) => transformWebPatch(source, COMPOSER),
    [COMPOSER_CONTENT]: (source) => transformWebPatch(source, COMPOSER_CONTENT),
    [MANIFEST]: transformManifest,
  };
  const files = readNativeFiles(extensionDir).map((entry) => {
    const transform = transforms[entry.relative];
    const next = entry.alreadyPatched ? entry.original : Buffer.from(transform(entry.original.toString('utf8')));
    if (sha256(next) !== compatibility.files[entry.relative].patched) {
      throw new Error(`Результат патча ${entry.relative} отличается от проверенной сборки. Файлы не изменены.`);
    }
    return { ...entry, next };
  });
  const editor = files.find(({ relative }) => relative === EDITOR);
  new vm.Script(editor.next.toString('utf8'), { filename: editor.file });
  for (const { relative, next } of files.filter(({ relative }) => relative.startsWith('webview/'))) {
    const syntax = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: next });
    if (syntax.status !== 0) throw new Error(`Проверка синтаксиса ${relative} не прошла. Файлы не изменены.`);
  }
  return files;
}

function atomicWrite(file, bytes) {
  const temporary = `${file}.codex-ui-${process.pid}.tmp`;
  const mode = fs.statSync(file).mode;
  const descriptor = fs.openSync(temporary, 'wx', mode);
  try {
    try {
      fs.writeFileSync(descriptor, bytes);
    } finally {
      fs.closeSync(descriptor);
    }
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function writeNativeFiles(files, backupDir) {
  if (files.some(({ file, original }) => !fs.readFileSync(file).equals(original))) {
    throw new Error('Файлы Codex изменились во время установки. Запустите восстановление ещё раз.');
  }
  const written = [];
  try {
    for (const entry of files) {
      if (entry.original.equals(entry.next)) continue;
      atomicWrite(entry.file, entry.next);
      written.push(entry);
    }
    if (files.some(({ file, next }) => !fs.readFileSync(file).equals(next))) {
      throw new Error('Проверка записанного патча не прошла.');
    }
  } catch (error) {
    let rollbackFailed = false;
    for (const { file, original, next } of written.reverse()) {
      try {
        if (fs.readFileSync(file).equals(next)) atomicWrite(file, original);
        else rollbackFailed = true;
      } catch {
        rollbackFailed = true;
      }
    }
    const result = rollbackFailed ? 'Часть файлов не удалось восстановить.' : 'Изменения патча отменены.';
    throw new Error(`Не удалось записать патч Codex. ${result} Резервная копия: ${backupDir}`, { cause: error });
  }
}

function backupNativeFiles(files, directory) {
  for (const { relative, original } of files) {
    const target = path.join(directory, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, original);
  }
}

function applyPatch(extensionDir, { checkOnly = false } = {}) {
  const target = path.resolve(extensionDir);
  const files = preparePatch(target);
  if (files.every(({ alreadyPatched }) => alreadyPatched)) return { status: 'already-patched', backupDir: null };
  if (checkOnly) return { status: 'compatible', backupDir: null };

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(os.homedir(), '.codex-ui-backups', `openai.chatgpt-${SUPPORTED_VERSION}-${stamp}`);
  backupNativeFiles(files, backupDir);
  fs.writeFileSync(path.join(backupDir, 'backup.json'), `${JSON.stringify({ sourceExtension: target, version: SUPPORTED_VERSION }, null, 2)}\n`);
  writeNativeFiles(files, backupDir);
  return { status: 'patched', backupDir };
}

function restoreBackup(backupDir) {
  const standalone = fs.existsSync(path.join(backupDir, 'backup.json'));
  const metadata = JSON.parse(fs.readFileSync(path.join(backupDir, standalone ? 'backup.json' : 'restore.json'), 'utf8'));
  const version = standalone ? metadata.version : metadata.codexVersion;
  const target = standalone ? metadata.sourceExtension : metadata.nativeTarget;
  if (version !== SUPPORTED_VERSION) throw new Error('Версия резервной копии не поддерживается этим восстановителем.');
  const backupNativeDir = standalone ? backupDir : path.join(backupDir, 'native');
  const originals = new Map(readNativeFiles(backupNativeDir)
    .map(({ relative, original }) => [relative, original]));
  const files = readNativeFiles(target).map((entry) => {
    let next = originals.get(entry.relative);
    return { ...entry, next };
  });
  writeNativeFiles(files, backupDir);
  return target;
}

if (require.main === module) {
  const [command, target] = process.argv.slice(2);
  try {
    if (command === 'check' && target) console.log(JSON.stringify(applyPatch(target, { checkOnly: true }), null, 2));
    else if (command === 'apply' && target) console.log(JSON.stringify(applyPatch(target), null, 2));
    else if (command === 'restore' && target) console.log(JSON.stringify({ status: 'restored', target: restoreBackup(target) }, null, 2));
    else throw new Error('Использование: node patch-openai-extension.js check|apply <каталог расширения> или restore <каталог резервной копии>');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = {
  SUPPORTED_VERSION, applyPatch, backupNativeFiles, preparePatch, restoreBackup, writeNativeFiles,
  transformExtension, transformManifest, transformWebPatch,
};
