'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const { spawnSync } = require('child_process');
const compatibility = require('./native-compatibility.json');

const SUPPORTED_VERSION = compatibility.version;
const EDITOR = 'out/extension.js';
const WEBVIEW = 'webview/assets/local-conversation-page-8246d41a3f39.js';
const COMPOSER = 'webview/assets/codex-composer-adapter-f59322b8bafe.js';
const COMPOSER_CONTENT = 'webview/assets/composer-content-2f5df537fc20.js';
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
  return dt.workspace.getConfiguration('codexHistory').get('enabled', true)
    && dt.extensions.getExtension('slava-local.codex-history-ui') != null;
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
  const route = dL(document.uri);
  if (route == null) throw new Error('Invalid Codex conversation URI.');
  const companion = dt.extensions.getExtension('slava-local.codex-history-ui');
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

  panel.title = L3e();
  panel.iconPath = {
    light: dt.Uri.joinPath(provider.extensionUri, 'resources', 'blossom-black.svg'),
    dark: dt.Uri.joinPath(provider.extensionUri, 'resources', 'blossom-white.svg'),
  };
  const entry = {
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
    if (entry.codexUiThreadId === id && provider.isPanelAlive(panel)) panel.title = L3e(title);
  };
  process.on(titleKey, updateTitle);
  panel.onDidDispose(() => process.off(titleKey, updateTitle));
  loadCodexUiTitle(panel, entry);

  await provider.initializeWebview(panel.webview, 'panel', panel.onDidDispose, () => provider.onPanelReady(panel));
  if (threadId == null || token.isCancellationRequested || !provider.isPanelAlive(panel)) return;
  provider.codexMcpConnection.getConversationSummary(threadId).then(({ summary }) => {
    if (token.isCancellationRequested || !provider.isPanelAlive(panel)) return;
    const savedTitle = entry.titleProvider?.get(threadId);
    const title = savedTitle ?? summary.preview;
    if (!savedTitle && title) panel.title = L3e(title);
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
  if (cachedTitle) panel.title = L3e(cachedTitle);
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
  dt.window.showWarningMessage('Codex загружается дольше 30 секунд.', 'Повторить загрузку')
    .then((choice) => { if (choice === 'Повторить загрузку') retry(); });
  timer = setTimeout(retry, 30000);
  return cancel;
}

const editorTitleHelpers = [publishNativeActivity, resolveCodexUiEditor, loadCodexUiTitle, bindCodexUiThread]
  .map((helper) => helper.toString()).join('\n');

function transformExtension(source) {
  const helpers = [codexUiEnabled, isCodexUiThreadId, editorTitleHelpers, warnOnSlowRenderer].join('\n');
  let patched = replaceOnce(source, 'function L3e(e){', `/* ${PATCH_MARKER} */\n${helpers}\nfunction L3e(e){`, 'вспомогательные функции редактора');
  patched = replaceOnce(patched, 'async resolveCustomEditor(t,r,n){let o=dL(t.uri);',
    'async resolveCustomEditor(t,r,n){if(codexUiEnabled())return resolveCodexUiEditor(this,t,r,n);let o=dL(t.uri);',
    'открытие редактора и восстановление вкладки');
  patched = replaceOnce(patched, 'async ensureRestoredConversationTabsResolved(){for(',
    'async ensureRestoredConversationTabsResolved(){if(codexUiEnabled())return;for(',
    'порядок восстановления вкладок');
  patched = replaceOnce(patched, 'async createNewPanel(){let t=pL("/extension/panel/new")',
    'async createNewPanel(){if(codexUiEnabled())return dt.commands.executeCommand("codexHistory.newChat");let t=pL("/extension/panel/new")',
    'штатная команда New Codex Agent');
  patched = replaceOnce(patched, 'registerCommand(Ger,async()=>{await Is(),j.triggerNewChatViaWebview()})',
    'registerCommand(Ger,async()=>{if(codexUiEnabled())return pr.commands.executeCommand("codexHistory.newChat");await Is(),j.triggerNewChatViaWebview()})',
    'штатная команда New Chat');
  patched = replaceOnce(patched, 'async handleMessage(t,r){switch(r.type){case"ready":',
    'async handleMessage(t,r){switch(r.type){case"codex-history-local-thread":bindCodexUiThread(this,t,r.threadId);break;case"ready":',
    'связь созданного чата с вкладкой');
  patched = replaceOnce(patched, 'if(this.isMcpNotificationMessage(t)){let{method:n,params:o}=t;this.requestUserInputAutoResolutionCoordinator',
    'if(this.isMcpNotificationMessage(t)){try{publishNativeActivity(t)}catch{}let{method:n,params:o}=t;this.requestUserInputAutoResolutionCoordinator',
    'события состояния и названия из основного процесса');
  patched = replaceOnce(patched, 'let s=new _q(l=>{this.logger.error("Webview renderer did not become ready"',
    'let cancelCodexUiRetry=null,s=new _q(l=>{if(r==="panel"&&codexUiEnabled()){cancelCodexUiRetry=warnOnSlowRenderer.call(this,t,s,r,this.extensionVersion,l);return}this.logger.error("Webview renderer did not become ready"',
    'ограниченный повтор медленной загрузки редактора');
  patched = replaceOnce(patched, 'let a=t.onDidReceiveMessage(l=>{if(s.markMessageReceived(),l.type===',
    'let a=t.onDidReceiveMessage(l=>{if(s.markMessageReceived(),cancelCodexUiRetry?.(),l.type===',
    'отмена повтора после ответа редактора');
  patched = replaceOnce(patched, 'this.subscriptions.push(a,n(()=>{s.dispose(),this.chunkedMessageSender.dispose(t)}))',
    'this.subscriptions.push(a,n(()=>{cancelCodexUiRetry?.(),s.dispose(),this.chunkedMessageSender.dispose(t)}))',
    'отмена повтора при закрытии редактора');
  return transformVpnExtension(addPlanShortcutMeta(patched));
}

function upgradePatchedEditor(source) {
  const firstHelper = 'function publishNativeActivity(';
  const nextHelper = 'function warnOnSlowRenderer(';
  const start = source.indexOf(firstHelper);
  const end = source.indexOf(nextHelper);
  if (start === -1 || end <= start || source.indexOf(firstHelper, start + 1) !== -1
    || source.indexOf(nextHelper, end + 1) !== -1) {
    throw new Error('Не найдены уникальные границы прежнего патча редактора. Файлы не изменены.');
  }
  return replaceOnce(source, source.slice(start, end), `${editorTitleHelpers}\n`, 'обновление заголовков вкладок');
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
    void dt.window.showWarningMessage(status === 'disconnected'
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
  let patched = replaceOnce(source, 'function L3e(e){', `${helpers}\nfunction L3e(e){`, 'проверка состояния Shadowrocket');
  const nativeMessage = 'async handleMessage(t,r){switch(r.type){case"codex-history-local-thread":';
  patched = replaceOnce(patched, nativeMessage, nativeMessage.replace('case"codex-history-local-thread":',
    `case"${SHADOWROCKET_CHECK}":await handleShadowrocketCheck(this,t,r.requestId);break;case"codex-history-local-thread":`),
  'запрос проверки Shadowrocket');
  const planMeta = `r.push('<meta name="${PLAN_SHORTCUT_META}">')`;
  return replaceOnce(patched, planMeta, `{${planMeta};if(process.platform==="darwin")r.push('<meta name="${SHADOWROCKET_META}">')}`,
    'маркер проверки Shadowrocket во вкладке адаптации');
}

function transformWebview(source) {
  // a is the resolved conversation ID, including after durable thread creation.
  const fragment = 'let y=v,b=r.value.routeKind===`local-thread`||r.value.routeKind===`client-local-thread`;if(s!=null&&a==null&&c==null)';
  const effect = `\n/* ${PATCH_MARKER} */ (0,Q.useEffect)(()=>{if(b&&a!=null&&document.querySelector('meta[name="initial-route"]')?.content.startsWith('/extension/panel/new?codexUiTab='))oe.dispatchMessage('codex-history-local-thread',{threadId:a})},[b,a]);\n`;
  return replaceOnce(source, fragment, fragment.replace(';if(', `;${effect}if(`), 'фактический идентификатор разговора в веб-представлении');
}

function handlePlanShortcut(event, enabled, togglePlanMode) {
  if (!enabled || event.defaultPrevented || event.key !== 'Tab' || !event.shiftKey
    || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
  if (!(event.target instanceof Element) || !event.target.closest('[data-codex-composer]')
    || event.target.closest('[data-codex-composer-root]') !== event.currentTarget) return;

  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat) togglePlanMode();
}

function transformComposer(source) {
  const fragment = 'let $i;return t[263]!==nn.kind||t[264]!==fi||t[265]!==hi||t[266]!==yi||t[267]!==bi||t[268]!==Qi?($i=(0,Q.jsxs)(`div`,{className:fi,ref:hi,"data-codex-composer-root":``,"data-composer-placement":gi,children:[yi,bi,Qi]}),t[263]=nn.kind,t[264]=fi,t[265]=hi,t[266]=yi,t[267]=bi,t[268]=Qi,t[269]=$i):$i=t[269],$i}';
  // Or and Er are the enabled flag and callback registered for composer.togglePlanMode.
  const replacement = fragment
    .replace('t[268]!==Qi?', 't[268]!==Qi||t[270]!==Or||t[271]!==Er?')
    .replace('ref:hi,', `ref:hi,onKeyDown:document.querySelector('meta[name="${PLAN_SHORTCUT_META}"]')?event=>handlePlanShortcut(event,Or,Er):undefined,`)
    .replace('t[269]=$i)', 't[269]=$i,t[270]=Or,t[271]=Er)');
  const patched = replaceOnce(source, 'function Z(e){let t=(0,Mr.c)(270),',
    `${handlePlanShortcut.toString()}\nfunction Z(e){let t=(0,Mr.c)(272),`, 'кэш редактора ввода');
  return replaceOnce(patched, fragment, replacement, 'Shift+Tab в редакторе ввода');
}

function requestShadowrocketStatus(bus, requestId) {
  return new Promise((resolve) => {
    const finish = (status) => {
      clearTimeout(timer);
      unsubscribe();
      resolve(status);
    };
    const unsubscribe = bus.subscribe(SHADOWROCKET_RESULT, (message) => {
      if (message.requestId === requestId) finish(message.status);
    });
    const timer = setTimeout(() => finish(null), 3000);
    try {
      bus.dispatchMessage(SHADOWROCKET_CHECK, { requestId });
    } catch {
      finish(null);
    }
  });
}

async function submitAfterShadowrocketCheck(view, readDraft, submit, showStatusError) {
  if (codexVpnChecks.has(view)) return;
  codexVpnChecks.add(view);
  try {
    const draft = readDraft();
    const status = await requestShadowrocketStatus(Xi, ++codexVpnRequestId);
    if (view.isDestroyed || !view.dom.isConnected) return;
    if (readDraft().some((value, index) => !Object.is(value, draft[index]))) return;
    if (status === null) showStatusError(SHADOWROCKET_STATUS_ERROR);
    if (status === 'connected') return submit();
  } finally {
    codexVpnChecks.delete(view);
  }
}

function transformComposerContent(source, reverse = false) {
  const helpers = [
    `const SHADOWROCKET_CHECK = ${JSON.stringify(SHADOWROCKET_CHECK)};`,
    `const SHADOWROCKET_RESULT = ${JSON.stringify(SHADOWROCKET_RESULT)};`,
    `const SHADOWROCKET_STATUS_ERROR = ${JSON.stringify(SHADOWROCKET_STATUS_ERROR)};`,
    'const codexVpnChecks = new WeakSet();',
    'let codexVpnRequestId = 0;',
    requestShadowrocketStatus.toString(),
    submitAfterShadowrocketCheck.toString(),
  ].join('\n');
  // qn is the composer controller, W its scope and hd the current submit target key.
  const guardedSubmit = `const readCodexVpnDraft=V(()=>[qn.view,qn.view.state.doc,W,hd,W.get(codexVpnDraft),W.get(ES),W.get(Wx)]);
const guardCodexVpnSubmit=V(submit=>document.querySelector('meta[name="${SHADOWROCKET_META}"]')
  ?submitAfterShadowrocketCheck(qn.view,readCodexVpnDraft,submit,message=>W.get(Uv).danger(message))
  :submit());
const submitWithShadowrocket=V((...args)=>guardCodexVpnSubmit(()=>uf(...args)));
`;
  const imports = 'import{$tt as nE';
  const replacements = [
    [imports, `import {z7 as codexVpnDraft} from './app-initial-27b45ff4c7f9.js';\n${helpers}\n${imports}`,
      'вспомогательные функции проверки перед отправкой'],
    ['let uf=V(lf);Hu(qn,!1);', `let uf=V(lf);\n${guardedSubmit}Hu(qn,!1);`, 'проверка Shadowrocket перед действием отправки'],
    ['maybeSendQueuedSteerMessage:ip,submit:uf,submitButtonMode:wu',
      'maybeSendQueuedSteerMessage:ip,submit:submitWithShadowrocket,submitButtonMode:wu', 'отправка из поля ввода'],
    ['maybeSendQueuedSteerMessage:ip,realtimePhase:Zf,setSelectedCollaborationMode:S,stopRealtime:Qf,submit:uf',
      'maybeSendQueuedSteerMessage:ip,realtimePhase:Zf,setSelectedCollaborationMode:S,stopRealtime:Qf,submit:submitWithShadowrocket',
      'альтернативная отправка из поля ввода'],
    ['onSubmit:()=>{Bx(ct,Vn),uf({focusComposerAfterSubmit:!0,navigation:`background`})}',
      'onSubmit:()=>guardCodexVpnSubmit(()=>{Bx(ct,Vn),uf({focusComposerAfterSubmit:!0,navigation:`background`})})',
      'отправка в фоновую вкладку с клавиатуры'],
    ['let Fh;t[698]===uf?Fh=t[699]:(Fh=e=>uf({followUpGesture:`primary`,focusComposerAfterSubmit:!0},e),t[698]=uf,t[699]=Fh);',
      'let Fh;t[698]===submitWithShadowrocket?Fh=t[699]:(Fh=e=>submitWithShadowrocket({followUpGesture:`primary`,focusComposerAfterSubmit:!0},e),t[698]=submitWithShadowrocket,t[699]=Fh);',
      'кнопка отправки'],
  ];
  return replacements.reduce((result, [original, patched, label]) => reverse
    ? replaceOnce(result, patched, original, label)
    : replaceOnce(result, original, patched, label), source);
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

function readNativeFiles(extensionDir, { legacyBackup = false } = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, MANIFEST), 'utf8'));
  if (manifest.name !== 'chatgpt' || manifest.publisher !== 'openai') {
    throw new Error('Выбранный каталог не является расширением openai.chatgpt.');
  }
  if (manifest.version !== SUPPORTED_VERSION) {
    throw new Error(`Установлен Codex ${manifest.version}; комплект проверен с ${SUPPORTED_VERSION}. Нужна адаптация патча к новой версии. Файлы не изменены.`);
  }
  const relatives = [EDITOR, WEBVIEW, COMPOSER, MANIFEST];
  if (!legacyBackup) relatives.push(COMPOSER_CONTENT);
  return relatives.map((relative) => {
    const file = path.join(extensionDir, relative);
    const original = fs.readFileSync(file);
    const checksum = sha256(original);
    const accepted = compatibility.files[relative];
    const previouslyPatched = relative === EDITOR && checksum === accepted.previousPatched;
    const beforeVpn = relative === EDITOR && checksum === accepted.beforeVpn;
    if (checksum !== accepted.original && checksum !== accepted.patched && !previouslyPatched && !beforeVpn) {
      throw new Error(`Контрольная сумма ${relative} не совпала с поддерживаемой сборкой Codex. Файлы не изменены.`);
    }
    return { relative, file, original, alreadyPatched: checksum === accepted.patched, previouslyPatched, beforeVpn };
  });
}

function preparePatch(extensionDir) {
  const transforms = {
    [EDITOR]: transformExtension,
    [WEBVIEW]: transformWebview,
    [COMPOSER]: transformComposer,
    [COMPOSER_CONTENT]: transformComposerContent,
    [MANIFEST]: transformManifest,
  };
  const files = readNativeFiles(extensionDir).map((entry) => {
    let transform = transforms[entry.relative];
    if (entry.beforeVpn) transform = transformVpnExtension;
    if (entry.previouslyPatched) transform = (source) => transformVpnExtension(upgradePatchedEditor(source));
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
  const legacyBackup = !fs.existsSync(path.join(backupNativeDir, COMPOSER_CONTENT));
  const originals = new Map(readNativeFiles(backupNativeDir, { legacyBackup })
    .map(({ relative, original }) => [relative, original]));
  const files = readNativeFiles(target).map((entry) => {
    let next = originals.get(entry.relative);
    // Earlier backups predate the composer content patch. Restore its verified original as well.
    if (entry.relative === COMPOSER_CONTENT && legacyBackup) {
      next = entry.alreadyPatched
        ? Buffer.from(transformComposerContent(entry.original.toString('utf8'), true))
        : entry.original;
      if (sha256(next) !== compatibility.files[COMPOSER_CONTENT].original) {
        throw new Error('Не удалось восстановить исходный редактор ввода. Файлы не изменены.');
      }
    }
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
  transformExtension, transformManifest, transformWebview, transformComposer, transformComposerContent,
};
