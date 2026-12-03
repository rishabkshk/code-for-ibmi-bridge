import * as vscode from 'vscode';
import { BridgeServer } from '../server/httpServer';
import { SecurityConfig } from '../security/guardrail';

export interface SettingsPayload {
  isRunning: boolean;
  host: string;
  port: number;
  configuredPort: number;
  token: string;
  autoStart: boolean;
  logCommands: boolean;
  cliMode: string;
  activeMethod: string;
  isNpm: boolean;
  isCli: boolean;
  fallbackScript: string;
  promptOnMissingNpm: boolean;
  generateAgentDoc: boolean;
  secConfig: SecurityConfig;
}

export class SettingsWebviewPanel {
  public static currentPanel: SettingsWebviewPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private readonly extensionUri: vscode.Uri;
  private disposables: vscode.Disposable[] = [];
  private isSaving: boolean = false;

  public static createOrShow(
    extensionUri: vscode.Uri,
    bridgeServer: BridgeServer | undefined,
    getSecurityConfig: () => SecurityConfig,
    onResetToken: () => Promise<string>,
    onStartServer: () => Promise<void>,
    onStopServer: () => Promise<void>,
    getEffectiveCliMode: (npmInstalled: boolean, cliGlobalInstalled?: boolean) => { mode: string; activeMethod: string },
    checkNpmInstalled: () => Promise<boolean>,
    getFallbackScriptPath: () => string,
    checkCodeforiGlobalInstalled?: () => Promise<boolean>,
    onRestartServer?: () => Promise<void>
  ) {
    const column = vscode.window.activeTextEditor
      ? vscode.window.activeTextEditor.viewColumn
      : undefined;

    if (SettingsWebviewPanel.currentPanel) {
      SettingsWebviewPanel.currentPanel.panel.reveal(column);
      SettingsWebviewPanel.currentPanel.refresh();
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'codeForIBMiBridgeSettings',
      'Code for IBM i Bridge Settings',
      column || vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [extensionUri]
      }
    );

    SettingsWebviewPanel.currentPanel = new SettingsWebviewPanel(
      panel,
      extensionUri,
      bridgeServer,
      getSecurityConfig,
      onResetToken,
      onStartServer,
      onStopServer,
      getEffectiveCliMode,
      checkNpmInstalled,
      getFallbackScriptPath,
      checkCodeforiGlobalInstalled,
      onRestartServer
    );
  }

  private constructor(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    private bridgeServer: BridgeServer | undefined,
    private getSecurityConfig: () => SecurityConfig,
    private onResetToken: () => Promise<string>,
    private onStartServer: () => Promise<void>,
    private onStopServer: () => Promise<void>,
    private getEffectiveCliMode: (npmInstalled: boolean, cliGlobalInstalled?: boolean) => { mode: string; activeMethod: string },
    private checkNpmInstalled: () => Promise<boolean>,
    private getFallbackScriptPath: () => string,
    private checkCodeforiGlobalInstalled?: () => Promise<boolean>,
    private onRestartServer?: () => Promise<void>
  ) {
    this.panel = panel;
    this.extensionUri = extensionUri;

    const initialPayload = this.buildPayloadSync(false);
    this.panel.webview.html = this.getHtmlForWebview(initialPayload);
    this.update();

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);

    this.panel.webview.onDidReceiveMessage(
      async (message) => {
        switch (message.command) {
          case 'saveAllSettings': {
            try {
              this.isSaving = true;
              if (message.settings && typeof message.settings === 'object') {
                const config = vscode.workspace.getConfiguration();
                for (const [key, value] of Object.entries(message.settings)) {
                  await config.update(key, value, vscode.ConfigurationTarget.Global);
                }
              }
              vscode.window.showInformationMessage('Code for IBM i Bridge: Settings saved.');
              this.panel.webview.postMessage({ command: 'savedAll', settings: message.settings });
            } catch (err: any) {
              const errMsg = err?.message || String(err);
              vscode.window.showErrorMessage(`Code for IBM i Bridge: Failed to save settings: ${errMsg}`);
              this.panel.webview.postMessage({ command: 'saveFailed', error: errMsg });
            } finally {
              this.isSaving = false;
              this.refresh();
            }
            break;
          }
          case 'startServer': {
            await this.onStartServer();
            this.refresh();
            break;
          }
          case 'stopServer': {
            await this.onStopServer();
            this.refresh();
            break;
          }
          case 'restartServer': {
            if (this.onRestartServer) {
              await this.onRestartServer();
            } else {
              await this.onStopServer();
              await this.onStartServer();
            }
            this.refresh();
            break;
          }
          case 'resetToken': {
            const confirm = await vscode.window.showWarningMessage(
              'Reset the Bridge authentication token? Active CLI clients will reload from ~/.codefori/bridge.json.',
              { modal: true },
              'Reset Token'
            );
            if (confirm === 'Reset Token') {
              await this.onResetToken();
              vscode.window.showInformationMessage('Code for IBM i Bridge: Authentication token reset.');
              this.refresh();
            }
            break;
          }
          case 'copyText': {
            if (message.text) {
              await vscode.env.clipboard.writeText(String(message.text));
              vscode.window.showInformationMessage(`${message.label || 'Value'} copied to clipboard.`);
            }
            break;
          }
          case 'installNpmCli': {
            vscode.commands.executeCommand('codeForIBMiBridge.installNpmCli');
            break;
          }
          case 'generateAgentDoc': {
            vscode.commands.executeCommand('codeForIBMiBridge.generateAgentDoc');
            break;
          }
          case 'showOutput': {
            vscode.commands.executeCommand('codeForIBMiBridge.showOutput');
            break;
          }
          case 'refresh': {
            this.refresh();
            break;
          }
        }
      },
      null,
      this.disposables
    );

    vscode.workspace.onDidChangeConfiguration(
      (e) => {
        if (!this.isSaving && e.affectsConfiguration('code-for-ibmi-bridge')) {
          this.refresh();
        }
      },
      null,
      this.disposables
    );
  }

  public async refresh() {
    this.update();
  }

  public dispose() {
    SettingsWebviewPanel.currentPanel = undefined;
    this.panel.dispose();
    while (this.disposables.length) {
      const x = this.disposables.pop();
      if (x) x.dispose();
    }
  }

  private buildPayloadSync(isNpm: boolean, isCli: boolean = false): SettingsPayload {
    const isRunning = this.bridgeServer?.isRunning() ?? false;
    const host = this.bridgeServer?.getHost() ?? '127.0.0.1';
    const port = this.bridgeServer?.getPort() ?? 0;
    const token = this.bridgeServer?.getToken() ?? '';
    const secConfig = this.getSecurityConfig();
    const { mode: cliMode, activeMethod } = this.getEffectiveCliMode(isNpm, isCli);
    const fallbackScript = this.getFallbackScriptPath();

    const config = vscode.workspace.getConfiguration('code-for-ibmi-bridge');
    const autoStart = config.get<boolean>('autoStart', true);
    const configuredPort = config.get<number>('port', 0);
    const promptOnMissingNpm = config.get<boolean>('promptOnMissingNpm', false);
    const generateAgentDoc = config.get<boolean>('generateAgentDoc', true);
    const logCommands = config.get<boolean>('logCommands', true);

    return {
      isRunning,
      host,
      port,
      configuredPort,
      token,
      autoStart,
      logCommands,
      cliMode,
      activeMethod,
      isNpm,
      isCli,
      fallbackScript,
      promptOnMissingNpm,
      generateAgentDoc,
      secConfig
    };
  }

  private async update() {
    try {
      const isNpm = await this.checkNpmInstalled();
      const isCli = this.checkCodeforiGlobalInstalled ? await this.checkCodeforiGlobalInstalled() : false;
      const payload = this.buildPayloadSync(isNpm, isCli);
      this.panel.webview.postMessage({ command: 'syncState', data: payload });
    } catch {
      // Non-fatal sync fallback
    }
  }

  private getHtmlForWebview(data: SettingsPayload): string {
    const nonce = getNonce();
    const cspSource = this.panel.webview.cspSource;
    const initialJson = JSON.stringify(data).replace(/</g, '\\u003c');

    const allowedCmds = escapeHtml((data.secConfig.allowedCommands || []).join('\n'));
    const blockedCmds = escapeHtml((data.secConfig.customBlockedCommands || []).join('\n'));
    const promptCmds = escapeHtml((data.secConfig.customPromptCommands || []).join('\n'));

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${cspSource};">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Code for IBM i Bridge Settings</title>
  <style>
    :root {
      --font-sans: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif);
      --font-mono: var(--vscode-editor-font-family, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);
      --bg-editor: var(--vscode-editor-background);
      --bg-surface: var(--vscode-sideBar-background, var(--vscode-editorWidget-background));
      --bg-hover: var(--vscode-list-hoverBackground, rgba(128, 128, 128, 0.08));
      --bg-code: var(--vscode-textCodeBlock-background, rgba(128, 128, 128, 0.14));
      --fg-primary: var(--vscode-foreground);
      --fg-muted: var(--vscode-descriptionForeground);
      --border-subtle: var(--vscode-panel-border, var(--vscode-widget-border, rgba(128, 128, 128, 0.22)));
      --border-input: var(--vscode-input-border, var(--border-subtle));
      --bg-input: var(--vscode-input-background);
      --fg-input: var(--vscode-input-foreground, var(--fg-primary));
      --bg-dropdown: var(--vscode-dropdown-background, var(--bg-input));
      --fg-dropdown: var(--vscode-dropdown-foreground, var(--fg-input));
      --border-dropdown: var(--vscode-dropdown-border, var(--border-input));
      --focus-border: var(--vscode-focusBorder, #007acc);
      --btn-bg: var(--vscode-button-background, #0e639c);
      --btn-fg: var(--vscode-button-foreground, #ffffff);
      --btn-hover: var(--vscode-button-hoverBackground, #1177bb);
      --btn-sec-bg: var(--vscode-button-secondaryBackground, rgba(128, 128, 128, 0.2));
      --btn-sec-fg: var(--vscode-button-secondaryForeground, var(--fg-primary));
      --btn-sec-hover: var(--vscode-button-secondaryHoverBackground, rgba(128, 128, 128, 0.3));
      --modified-bar: var(--vscode-settings-modifiedItemIndicator, var(--focus-border));
      --status-ok: var(--vscode-testing-iconPassed, #388a34);
      --status-err: var(--vscode-testing-iconFailed, #f14c4c);
      --status-warn: var(--vscode-editorWarning-foreground, #cca700);
    }

    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }

    body {
      font-family: var(--font-sans);
      background-color: var(--bg-editor);
      color: var(--fg-primary);
      font-size: 13px;
      line-height: 1.45;
      -webkit-font-smoothing: antialiased;
    }

    .page {
      max-width: 920px;
      margin: 0 auto;
      padding: 0 28px 56px 28px;
    }

    /* Sticky Header */
    .topbar {
      position: sticky;
      top: 0;
      z-index: 50;
      background-color: var(--bg-editor);
      border-bottom: 1px solid var(--border-subtle);
      padding-top: 18px;
    }

    .topbar-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 16px;
      flex-wrap: wrap;
      margin-bottom: 14px;
    }

    .title-block {
      display: flex;
      align-items: center;
      gap: 12px;
      flex-wrap: wrap;
    }

    .title-block h1 {
      font-size: 18px;
      font-weight: 600;
      letter-spacing: -0.01em;
    }

    .status-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 11.5px;
      font-weight: 500;
      padding: 2px 9px;
      border-radius: 3px;
      border: 1px solid var(--border-subtle);
      background-color: var(--bg-surface);
      color: var(--fg-primary);
    }

    .status-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      flex-shrink: 0;
    }

    .status-pill.running .status-dot {
      background-color: var(--status-ok);
    }

    .status-pill.stopped .status-dot {
      background-color: var(--status-err);
    }

    .topbar-actions {
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .dirty-label {
      font-size: 11.5px;
      color: var(--fg-muted);
      margin-right: 4px;
      display: none;
    }

    .dirty-label.visible {
      display: inline;
      color: var(--status-warn);
    }

    .saved-label {
      font-size: 11.5px;
      color: var(--status-ok);
      margin-right: 4px;
      opacity: 0;
      transition: opacity 0.2s ease;
    }

    .saved-label.visible {
      opacity: 1;
    }

    /* Tabs */
    .tabs {
      display: flex;
      gap: 4px;
      overflow-x: auto;
    }

    .tab-btn {
      background: transparent;
      border: none;
      border-bottom: 2px solid transparent;
      color: var(--fg-muted);
      font-family: inherit;
      font-size: 12.5px;
      font-weight: 500;
      padding: 8px 14px;
      cursor: pointer;
      white-space: nowrap;
      transition: color 0.12s ease, border-color 0.12s ease;
    }

    .tab-btn:hover {
      color: var(--fg-primary);
    }

    .tab-btn.active {
      color: var(--fg-primary);
      border-bottom-color: var(--vscode-panelTitleActiveBorder, var(--focus-border));
      font-weight: 600;
    }

    .tab-btn:focus-visible {
      outline: 1px solid var(--focus-border);
      outline-offset: -2px;
    }

    .tab-pane {
      display: none;
      padding-top: 22px;
    }

    .tab-pane.active {
      display: block;
    }

    /* Section Groups */
    .group {
      margin-bottom: 28px;
    }

    .group-header {
      padding-bottom: 8px;
      border-bottom: 1px solid var(--border-subtle);
      margin-bottom: 2px;
    }

    .group-title {
      font-size: 13px;
      font-weight: 600;
      color: var(--fg-primary);
    }

    .group-desc {
      font-size: 12px;
      color: var(--fg-muted);
      margin-top: 2px;
    }

    /* Setting Rows (VS Code native flat row list) */
    .setting-list {
      display: flex;
      flex-direction: column;
    }

    .setting-row {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 24px;
      padding: 13px 12px;
      border-bottom: 1px solid var(--border-subtle);
      border-left: 2px solid transparent;
      transition: background-color 0.1s ease;
    }

    .setting-row:hover {
      background-color: var(--bg-hover);
    }

    .setting-row.is-modified {
      border-left-color: var(--modified-bar);
    }

    .setting-row.stacked {
      flex-direction: column;
      align-items: stretch;
      gap: 10px;
    }

    .setting-meta {
      flex: 1;
      min-width: 0;
    }

    .setting-title-row {
      display: flex;
      align-items: baseline;
      gap: 8px;
      flex-wrap: wrap;
    }

    .setting-title {
      font-size: 13px;
      font-weight: 500;
      color: var(--fg-primary);
    }

    .setting-key {
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--fg-muted);
      opacity: 0.85;
    }

    .setting-desc {
      font-size: 12px;
      color: var(--fg-muted);
      margin-top: 3px;
      max-width: 580px;
    }

    .setting-control {
      flex-shrink: 0;
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
      min-width: 220px;
      padding-top: 2px;
    }

    /* Surface panels for runtime status / CLI summary / token */
    .surface-panel {
      background-color: var(--bg-surface);
      border: 1px solid var(--border-subtle);
      border-radius: 4px;
      padding: 14px 16px;
      margin-top: 10px;
    }

    .runtime-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 16px;
      flex-wrap: wrap;
    }

    .runtime-meta {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }

    .runtime-label {
      font-size: 12.5px;
      font-weight: 600;
    }

    .runtime-sub {
      font-family: var(--font-mono);
      font-size: 11.5px;
      color: var(--fg-muted);
    }

    .btn-row {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    /* Buttons */
    .btn {
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      padding: 5px 12px;
      border-radius: 2px;
      border: 1px solid transparent;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      background-color: var(--btn-bg);
      color: var(--btn-fg);
      line-height: 1.4;
      white-space: nowrap;
    }

    .btn:hover:not(:disabled) {
      background-color: var(--btn-hover);
    }

    .btn:disabled {
      opacity: 0.45;
      cursor: default;
    }

    .btn-secondary {
      background-color: var(--btn-sec-bg);
      color: var(--btn-sec-fg);
    }

    .btn-secondary:hover:not(:disabled) {
      background-color: var(--btn-sec-hover);
    }

    .btn-ghost {
      background-color: transparent;
      color: var(--fg-muted);
      border: 1px solid var(--border-subtle);
    }

    .btn-ghost:hover:not(:disabled) {
      color: var(--fg-primary);
      background-color: var(--bg-hover);
    }

    .btn:focus-visible {
      outline: 1px solid var(--focus-border);
      outline-offset: 1px;
    }

    .icon {
      width: 14px;
      height: 14px;
      flex-shrink: 0;
      display: inline-block;
    }

    /* Inputs & Controls */
    select, input[type="text"], input[type="password"], input[type="number"], textarea {
      font-family: var(--font-sans);
      font-size: 12.5px;
      background-color: var(--bg-input);
      color: var(--fg-input);
      border: 1px solid var(--border-input);
      border-radius: 2px;
      padding: 4px 8px;
      outline: none;
    }

    select {
      background-color: var(--bg-dropdown);
      color: var(--fg-dropdown);
      border-color: var(--border-dropdown);
      min-width: 220px;
      cursor: pointer;
      height: 28px;
    }

    input[type="number"] {
      width: 110px;
      height: 28px;
      text-align: right;
      font-family: var(--font-mono);
    }

    input[type="text"], input[type="password"] {
      height: 28px;
    }

    textarea {
      width: 100%;
      min-height: 92px;
      resize: vertical;
      font-family: var(--font-mono);
      font-size: 12px;
      line-height: 1.5;
      padding: 8px 10px;
    }

    select:focus, input:focus, textarea:focus {
      border-color: var(--focus-border);
    }

    /* Toggle Switch */
    .switch {
      position: relative;
      display: inline-flex;
      align-items: center;
      cursor: pointer;
    }

    .switch input {
      position: absolute;
      opacity: 0;
      width: 0;
      height: 0;
    }

    .switch-track {
      width: 34px;
      height: 18px;
      background-color: var(--btn-sec-bg);
      border: 1px solid var(--border-input);
      border-radius: 9px;
      position: relative;
      transition: background-color 0.15s ease, border-color 0.15s ease;
    }

    .switch-thumb {
      width: 12px;
      height: 12px;
      border-radius: 50%;
      background-color: var(--fg-primary);
      position: absolute;
      top: 2px;
      left: 2px;
      transition: transform 0.15s ease, background-color 0.15s ease;
    }

    .switch input:checked + .switch-track {
      background-color: var(--btn-bg);
      border-color: var(--btn-bg);
    }

    .switch input:checked + .switch-track .switch-thumb {
      transform: translateX(16px);
      background-color: var(--btn-fg);
    }

    .switch input:focus-visible + .switch-track {
      outline: 1px solid var(--focus-border);
      outline-offset: 2px;
    }

    /* Key/Value Specs Grid */
    .kv-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 12px;
      margin-bottom: 12px;
    }

    .kv-item {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }

    .kv-label {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--fg-muted);
    }

    .kv-val {
      font-size: 12.5px;
      font-weight: 500;
      color: var(--fg-primary);
    }

    .mono-box {
      font-family: var(--font-mono);
      font-size: 11.5px;
      background-color: var(--bg-code);
      padding: 5px 8px;
      border-radius: 2px;
      border: 1px solid var(--border-subtle);
      word-break: break-all;
      color: var(--fg-primary);
    }

    .token-row {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      width: 100%;
    }

    .token-input {
      flex: 1;
      min-width: 240px;
      max-width: 420px;
      font-family: var(--font-mono) !important;
      font-size: 12px !important;
    }

    .rule-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
    }

    .count-badge {
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--fg-muted);
      background-color: var(--bg-code);
      padding: 1px 7px;
      border-radius: 10px;
    }

    .callout {
      background-color: var(--bg-surface);
      border-left: 3px solid var(--focus-border);
      border-top: 1px solid var(--border-subtle);
      border-right: 1px solid var(--border-subtle);
      border-bottom: 1px solid var(--border-subtle);
      padding: 10px 14px;
      border-radius: 0 3px 3px 0;
      font-size: 12px;
      color: var(--fg-muted);
      margin-bottom: 20px;
    }

    .callout strong {
      color: var(--fg-primary);
    }

    .unit-label {
      font-size: 11.5px;
      color: var(--fg-muted);
      min-width: 42px;
    }

    @media (max-width: 680px) {
      .setting-row {
        flex-direction: column;
        gap: 10px;
      }
      .setting-control {
        min-width: 0;
        width: 100%;
        justify-content: flex-start;
      }
    }
  </style>
</head>
<body>
  <div class="page">
    <header class="topbar">
      <div class="topbar-row">
        <div class="title-block">
          <h1>Code for IBM i Bridge</h1>
          <span id="badge-status" class="status-pill ${data.isRunning ? 'running' : 'stopped'}">
            <span class="status-dot"></span>
            <span id="status-text">${data.isRunning ? `Running · ${escapeHtml(data.host)}:${data.port}` : 'Stopped'}</span>
          </span>
        </div>
        <div class="topbar-actions">
          <span id="header-dirty-label" class="dirty-label">Unsaved changes</span>
          <span id="header-save-indicator" class="saved-label">Saved</span>
          <button type="button" id="btn-discard" class="btn btn-ghost" style="display: none;">Discard</button>
          <button type="button" id="btn-save-all" class="btn" disabled>Save Changes</button>
        </div>
      </div>

      <nav class="tabs" role="tablist">
        <button type="button" class="tab-btn active" data-tab="server" role="tab">General &amp; Server</button>
        <button type="button" class="tab-btn" data-tab="cli" role="tab">CLI &amp; Agents</button>
        <button type="button" class="tab-btn" data-tab="security" role="tab">Security Policies</button>
        <button type="button" class="tab-btn" data-tab="commands" role="tab">Command Rules</button>
      </nav>
    </header>

    <!-- TAB 1: GENERAL & SERVER -->
    <div id="tab-server" class="tab-pane active">
      <section class="group">
        <div class="group-header">
          <div class="group-title">Runtime &amp; Lifecycle</div>
          <div class="group-desc">Manage the local loopback HTTP bridge server process and diagnostic log.</div>
        </div>
        <div class="surface-panel">
          <div class="runtime-bar">
            <div class="runtime-meta">
              <div id="server-lifecycle-title" class="runtime-label">${data.isRunning ? 'Bridge Server Active' : 'Bridge Server Stopped'}</div>
              <div id="server-lifecycle-desc" class="runtime-sub">${data.isRunning ? `Listening on http://${escapeHtml(data.host)}:${data.port}` : 'Not listening'}</div>
            </div>
            <div class="btn-row">
              <button type="button" id="btn-start-server" class="btn" style="display: ${!data.isRunning ? 'inline-flex' : 'none'};">Start Server</button>
              <button type="button" id="btn-restart-server" class="btn btn-secondary" style="display: ${data.isRunning ? 'inline-flex' : 'none'};">Restart</button>
              <button type="button" id="btn-stop-server" class="btn btn-secondary" style="display: ${data.isRunning ? 'inline-flex' : 'none'};">Stop</button>
              <button type="button" id="btn-open-output" class="btn btn-ghost">View Output Log</button>
            </div>
          </div>
        </div>
      </section>

      <section class="group">
        <div class="group-header">
          <div class="group-title">Server Configuration</div>
          <div class="group-desc">Startup behavior, port binding, and command execution logging.</div>
        </div>
        <div class="setting-list">
          <div class="setting-row" data-setting-row="autoStart">
            <div class="setting-meta">
              <div class="setting-title-row">
                <span class="setting-title">Auto-Start on Activation</span>
                <span class="setting-key">code-for-ibmi-bridge.autoStart</span>
              </div>
              <div class="setting-desc">Automatically start the local HTTP bridge server when VS Code activates the extension.</div>
            </div>
            <div class="setting-control">
              <label class="switch">
                <input type="checkbox" id="check-autostart" ${data.autoStart ? 'checked' : ''}>
                <span class="switch-track"><span class="switch-thumb"></span></span>
              </label>
            </div>
          </div>

          <div class="setting-row" data-setting-row="port">
            <div class="setting-meta">
              <div class="setting-title-row">
                <span class="setting-title">Server Port</span>
                <span class="setting-key">code-for-ibmi-bridge.port</span>
              </div>
              <div class="setting-desc">Loopback port for the HTTP bridge. Use 0 to allocate an ephemeral port dynamically.</div>
            </div>
            <div class="setting-control">
              <input type="number" id="input-port" min="0" max="65535" value="${data.configuredPort}">
              <span class="unit-label">0 = auto</span>
            </div>
          </div>

          <div class="setting-row" data-setting-row="logCommands">
            <div class="setting-meta">
              <div class="setting-title-row">
                <span class="setting-title">Log Executed Commands &amp; Results</span>
                <span class="setting-key">code-for-ibmi-bridge.logCommands</span>
              </div>
              <div class="setting-desc">Write incoming bridge actions, CL commands, SQL queries, and returned payloads to the Bridge Output channel.</div>
            </div>
            <div class="setting-control">
              <label class="switch">
                <input type="checkbox" id="check-logcommands" ${data.logCommands ? 'checked' : ''}>
                <span class="switch-track"><span class="switch-thumb"></span></span>
              </label>
            </div>
          </div>
        </div>
      </section>

      <section class="group">
        <div class="group-header">
          <div class="group-title">Authentication &amp; Discovery</div>
          <div class="group-desc">Bearer credentials and local discovery file used by the CLI for automatic handshake.</div>
        </div>
        <div class="setting-list">
          <div class="setting-row stacked">
            <div class="setting-meta">
              <div class="setting-title-row">
                <span class="setting-title">Bearer Token</span>
                <span class="setting-key">X-CodeForIBMi-Token</span>
              </div>
              <div class="setting-desc">Required on every local HTTP request to authenticate CLI sessions against this bridge instance.</div>
            </div>
            <div class="token-row">
              <input type="password" id="token-display" class="token-input" value="${escapeHtml(data.token)}" readonly>
              <button type="button" id="btn-toggle-token" class="btn btn-ghost">Reveal</button>
              <button type="button" id="btn-copy-token" class="btn btn-secondary">Copy Token</button>
              <button type="button" id="btn-reset-token" class="btn btn-secondary">Reset Token</button>
            </div>
          </div>

          <div class="setting-row">
            <div class="setting-meta">
              <div class="setting-title-row">
                <span class="setting-title">Discovery State File</span>
              </div>
              <div class="setting-desc">Written automatically on server start so CLI commands resolve host, port, and token without manual flags.</div>
            </div>
            <div class="setting-control">
              <span class="mono-box">~/.codefori/bridge.json</span>
              <button type="button" id="btn-copy-statepath" class="btn btn-ghost">Copy</button>
            </div>
          </div>
        </div>
      </section>
    </div>

    <!-- TAB 2: CLI & AGENTS -->
    <div id="tab-cli" class="tab-pane">
      <section class="group">
        <div class="group-header">
          <div class="group-title">Detected CLI Environment</div>
          <div class="group-desc">Live runtime detection for Node.js, the global npm CLI, and the zero-dependency shell script.</div>
        </div>
        <div class="surface-panel">
          <div class="kv-grid">
            <div class="kv-item">
              <span class="kv-label">Node.js / npm</span>
              <span id="kv-npm" class="kv-val">${data.isNpm ? 'Detected' : 'Not detected'}</span>
            </div>
            <div class="kv-item">
              <span class="kv-label">Global npm CLI</span>
              <span id="kv-globalcli" class="kv-val">${data.isCli ? 'Installed' : 'Not installed'}</span>
            </div>
            <div class="kv-item">
              <span class="kv-label">Active Client</span>
              <span id="kv-activeclient" class="kv-val">${data.activeMethod === 'npm' ? '@rishabkshk/codefori-cli' : 'codefori.sh (Git Bash / POSIX)'}</span>
            </div>
          </div>
          <div style="margin-bottom: 12px;">
            <div class="kv-label" style="margin-bottom: 4px;">Resolved Script / Binary Path</div>
            <div id="script-path-display" class="mono-box">${escapeHtml(data.fallbackScript)}</div>
          </div>
          <div class="btn-row">
            <button type="button" id="btn-copy-fallback" class="btn">Copy CLI Command</button>
            <button type="button" id="btn-install-npm" class="btn btn-secondary">Install via npm</button>
            <button type="button" id="btn-copy-path" class="btn btn-ghost">Copy PATH Export</button>
            <button type="button" id="btn-copy-env" class="btn btn-ghost">Copy Env Vars</button>
          </div>
        </div>
      </section>

      <section class="group">
        <div class="group-header">
          <div class="group-title">CLI Client Resolution</div>
          <div class="group-desc">Control which CLI backend is advertised to terminals and AI coding agents.</div>
        </div>
        <div class="setting-list">
          <div class="setting-row" data-setting-row="cliMode">
            <div class="setting-meta">
              <div class="setting-title-row">
                <span class="setting-title">CLI Interaction Mode</span>
                <span class="setting-key">code-for-ibmi-bridge.cliMode</span>
              </div>
              <div class="setting-desc">Prefer the global Node.js package when available (auto), force npm, or force the zero-dependency Git Bash / POSIX script.</div>
            </div>
            <div class="setting-control">
              <select id="select-climode">
                <option value="auto" ${data.cliMode === 'auto' ? 'selected' : ''}>auto (Prefer npm, fallback curl)</option>
                <option value="npm" ${data.cliMode === 'npm' ? 'selected' : ''}>npm (Node.js global package)</option>
                <option value="curl" ${data.cliMode === 'curl' ? 'selected' : ''}>curl (Git Bash / POSIX script)</option>
              </select>
            </div>
          </div>

          <div class="setting-row" data-setting-row="promptOnMissingNpm">
            <div class="setting-meta">
              <div class="setting-title-row">
                <span class="setting-title">Prompt When Node.js Is Missing</span>
                <span class="setting-key">code-for-ibmi-bridge.promptOnMissingNpm</span>
              </div>
              <div class="setting-desc">Show a one-time notice with fallback shell instructions when npm is not detected on PATH.</div>
            </div>
            <div class="setting-control">
              <label class="switch">
                <input type="checkbox" id="check-prompt-npm" ${data.promptOnMissingNpm ? 'checked' : ''}>
                <span class="switch-track"><span class="switch-thumb"></span></span>
              </label>
            </div>
          </div>
        </div>
      </section>

      <section class="group">
        <div class="group-header">
          <div class="group-title">AI Agent Documentation</div>
          <div class="group-desc">Keep workspace instructions synchronized for coding assistants when .vscode/actions.json exists.</div>
        </div>
        <div class="setting-list">
          <div class="setting-row" data-setting-row="generateAgentDoc">
            <div class="setting-meta">
              <div class="setting-title-row">
                <span class="setting-title">Maintain AGENTS.md Guidelines</span>
                <span class="setting-key">code-for-ibmi-bridge.generateAgentDoc</span>
              </div>
              <div class="setting-desc">Prompt to create or silently refresh the managed bridge section inside workspace AGENTS.md files on startup.</div>
            </div>
            <div class="setting-control">
              <button type="button" id="btn-generate-agent-doc" class="btn btn-secondary">Sync Now</button>
              <label class="switch">
                <input type="checkbox" id="check-generate-agent-doc" ${data.generateAgentDoc ? 'checked' : ''}>
                <span class="switch-track"><span class="switch-thumb"></span></span>
              </label>
            </div>
          </div>
        </div>
      </section>
    </div>

    <!-- TAB 3: SECURITY POLICIES -->
    <div id="tab-security" class="tab-pane">
      <div class="callout">
        <strong>Security Guardrails:</strong> Every bridge request is verified for CLI origin, evaluated against policy mode (<strong>block</strong>, <strong>prompt</strong>, <strong>modal</strong>, or <strong>allow</strong>), and audited against destructive command patterns before touching IBM i.
      </div>

      <section class="group">
        <div class="group-header">
          <div class="group-title">Access Control &amp; Inspection</div>
          <div class="group-desc">Client identity enforcement, workspace action scanning, and confirmation timeout limits.</div>
        </div>
        <div class="setting-list">
          <div class="setting-row" data-setting-row="requireCliClient">
            <div class="setting-meta">
              <div class="setting-title-row">
                <span class="setting-title">Require Official CLI Client</span>
                <span class="setting-key">code-for-ibmi-bridge.security.requireCliClient</span>
              </div>
              <div class="setting-desc">Block raw curl or ad-hoc HTTP requests to the bridge port and enforce requests from codefori / codefori.sh.</div>
            </div>
            <div class="setting-control">
              <label class="switch">
                <input type="checkbox" id="check-require-cli" ${data.secConfig.requireCliClient !== false ? 'checked' : ''}>
                <span class="switch-track"><span class="switch-thumb"></span></span>
              </label>
            </div>
          </div>

          <div class="setting-row" data-setting-row="enableActionInspection">
            <div class="setting-meta">
              <div class="setting-title-row">
                <span class="setting-title">Inspect Workspace Actions</span>
                <span class="setting-key">code-for-ibmi-bridge.security.enableActionInspection</span>
              </div>
              <div class="setting-desc">Scan commands resolved from .vscode/actions.json against destructive rules and blocked lists before execution.</div>
            </div>
            <div class="setting-control">
              <label class="switch">
                <input type="checkbox" id="check-actioninsp" ${data.secConfig.enableActionInspection ? 'checked' : ''}>
                <span class="switch-track"><span class="switch-thumb"></span></span>
              </label>
            </div>
          </div>

          <div class="setting-row" data-setting-row="promptTimeoutSeconds">
            <div class="setting-meta">
              <div class="setting-title-row">
                <span class="setting-title">Modal Approval Timeout</span>
                <span class="setting-key">code-for-ibmi-bridge.security.promptTimeoutSeconds</span>
              </div>
              <div class="setting-desc">Maximum time to wait for interactive approval in VS Code before automatically rejecting the request.</div>
            </div>
            <div class="setting-control">
              <input type="number" id="input-timeout" min="5" max="600" value="${data.secConfig.promptTimeoutSeconds ?? 60}">
              <span class="unit-label">sec</span>
            </div>
          </div>
        </div>
      </section>

      <section class="group">
        <div class="group-header">
          <div class="group-title">Execution Guardrails</div>
          <div class="group-desc">Policy enforcement across destructive commands, SQL statements, direct CL calls, and deployments.</div>
        </div>
        <div class="setting-list">
          <div class="setting-row" data-setting-row="policy">
            <div class="setting-meta">
              <div class="setting-title-row">
                <span class="setting-title">Destructive Command Patterns</span>
                <span class="setting-key">code-for-ibmi-bridge.security.policy</span>
              </div>
              <div class="setting-desc">Governs high-risk CL and SQL operations such as DLTLIB, DLTF, CLRPFM, DROP, and PWRDWNSYS.</div>
            </div>
            <div class="setting-control">
              <select id="select-policy">
                <option value="prompt" ${data.secConfig.policy === 'prompt' ? 'selected' : ''}>prompt (Require --confirm)</option>
                <option value="modal" ${data.secConfig.policy === 'modal' ? 'selected' : ''}>modal (VS Code confirmation)</option>
                <option value="block" ${data.secConfig.policy === 'block' ? 'selected' : ''}>block (Reject automatically)</option>
                <option value="allow" ${data.secConfig.policy === 'allow' ? 'selected' : ''}>allow (Permit without prompt)</option>
              </select>
            </div>
          </div>

          <div class="setting-row" data-setting-row="sqlPolicy">
            <div class="setting-meta">
              <div class="setting-title-row">
                <span class="setting-title">SQL Statement Policy</span>
                <span class="setting-key">code-for-ibmi-bridge.security.sqlPolicy</span>
              </div>
              <div class="setting-desc">Controls /run-sql execution. select-only permits read-only queries freely while blocking DML/DDL mutations.</div>
            </div>
            <div class="setting-control">
              <select id="select-sql">
                <option value="select-only" ${data.secConfig.sqlPolicy === 'select-only' ? 'selected' : ''}>select-only (Read-only queries)</option>
                <option value="prompt" ${data.secConfig.sqlPolicy === 'prompt' ? 'selected' : ''}>prompt (Writes require --confirm)</option>
                <option value="modal" ${data.secConfig.sqlPolicy === 'modal' ? 'selected' : ''}>modal (Writes show dialog)</option>
                <option value="block" ${data.secConfig.sqlPolicy === 'block' ? 'selected' : ''}>block (Disable all SQL)</option>
                <option value="allow" ${data.secConfig.sqlPolicy === 'allow' ? 'selected' : ''}>allow (Permit all SQL)</option>
              </select>
            </div>
          </div>

          <div class="setting-row" data-setting-row="clPolicy">
            <div class="setting-meta">
              <div class="setting-title-row">
                <span class="setting-title">Direct CL Commands</span>
                <span class="setting-key">code-for-ibmi-bridge.security.clPolicy</span>
              </div>
              <div class="setting-desc">Governs ad-hoc CL execution via /run-cl. Workspace actions configured in .vscode/actions.json are exempt.</div>
            </div>
            <div class="setting-control">
              <select id="select-cl">
                <option value="prompt" ${data.secConfig.clPolicy === 'prompt' ? 'selected' : ''}>prompt (Require --confirm)</option>
                <option value="modal" ${data.secConfig.clPolicy === 'modal' ? 'selected' : ''}>modal (VS Code confirmation)</option>
                <option value="block" ${data.secConfig.clPolicy === 'block' ? 'selected' : ''}>block (Reject direct CL)</option>
                <option value="allow" ${data.secConfig.clPolicy === 'allow' ? 'selected' : ''}>allow (Permit direct CL)</option>
              </select>
            </div>
          </div>

          <div class="setting-row" data-setting-row="deployPolicy">
            <div class="setting-meta">
              <div class="setting-title-row">
                <span class="setting-title">Workspace IFS Deployments</span>
                <span class="setting-key">code-for-ibmi-bridge.security.deployPolicy</span>
              </div>
              <div class="setting-desc">Prioritizes targeted file selection (--files) and enforces confirmation for blanket workspace deploys.</div>
            </div>
            <div class="setting-control">
              <select id="select-deploy">
                <option value="prompt" ${data.secConfig.deployPolicy === 'prompt' ? 'selected' : ''}>prompt (Blanket requires --confirm)</option>
                <option value="modal" ${data.secConfig.deployPolicy === 'modal' ? 'selected' : ''}>modal (VS Code confirmation)</option>
                <option value="block" ${data.secConfig.deployPolicy === 'block' ? 'selected' : ''}>block (Targeted files only)</option>
                <option value="allow" ${data.secConfig.deployPolicy === 'allow' ? 'selected' : ''}>allow (Permit all deploys)</option>
              </select>
            </div>
          </div>
        </div>
      </section>

      <section class="group">
        <div class="group-header">
          <div class="group-title">Shell Environments</div>
          <div class="group-desc">Restricted POSIX and Qshell execution paths disabled by default to limit arbitrary shell access.</div>
        </div>
        <div class="setting-list">
          <div class="setting-row" data-setting-row="qshPolicy">
            <div class="setting-meta">
              <div class="setting-title-row">
                <span class="setting-title">QSH Execution Policy</span>
                <span class="setting-key">code-for-ibmi-bridge.security.qshPolicy</span>
              </div>
              <div class="setting-desc">Governs QSH shell commands, STRQSH invocations, and workspace actions targeting the QSH environment.</div>
            </div>
            <div class="setting-control">
              <select id="select-qsh">
                <option value="block" ${data.secConfig.qshPolicy === 'block' ? 'selected' : ''}>block (Disabled - Default)</option>
                <option value="prompt" ${data.secConfig.qshPolicy === 'prompt' ? 'selected' : ''}>prompt (Require --confirm)</option>
                <option value="modal" ${data.secConfig.qshPolicy === 'modal' ? 'selected' : ''}>modal (VS Code confirmation)</option>
                <option value="allow" ${data.secConfig.qshPolicy === 'allow' ? 'selected' : ''}>allow (Permit QSH)</option>
              </select>
            </div>
          </div>

          <div class="setting-row" data-setting-row="pasePolicy">
            <div class="setting-meta">
              <div class="setting-title-row">
                <span class="setting-title">PASE Execution Policy</span>
                <span class="setting-key">code-for-ibmi-bridge.security.pasePolicy</span>
              </div>
              <div class="setting-desc">Governs direct PASE shell execution and PASE-targeted actions. Prevents shell bypass via QP2SHELL.</div>
            </div>
            <div class="setting-control">
              <select id="select-pase">
                <option value="block" ${data.secConfig.pasePolicy === 'block' ? 'selected' : ''}>block (Disabled - Default)</option>
                <option value="prompt" ${data.secConfig.pasePolicy === 'prompt' ? 'selected' : ''}>prompt (Require --confirm)</option>
                <option value="modal" ${data.secConfig.pasePolicy === 'modal' ? 'selected' : ''}>modal (VS Code confirmation)</option>
                <option value="allow" ${data.secConfig.pasePolicy === 'allow' ? 'selected' : ''}>allow (Permit PASE)</option>
              </select>
            </div>
          </div>
        </div>
      </section>
    </div>

    <!-- TAB 4: COMMAND RULES -->
    <div id="tab-commands" class="tab-pane">
      <div class="callout">
        <strong>Evaluation Order:</strong> Rules are checked top-to-bottom: <strong>1. Custom Blocked</strong> → <strong>2. Allowed Whitelist</strong> → <strong>3. Custom Prompt</strong> → <strong>4. Built-in Destructive Patterns</strong>. Enter one command name, prefix, or regular expression per line.
      </div>

      <section class="group">
        <div class="group-header">
          <div class="group-title">Custom Command Filters</div>
          <div class="group-desc">Override guardrail decisions for specific CL commands, prefixes, or regex patterns.</div>
        </div>
        <div class="setting-list">
          <div class="setting-row stacked" data-setting-row="customBlockedCommands">
            <div class="rule-header">
              <div class="setting-meta">
                <div class="setting-title-row">
                  <span class="setting-title">Unconditionally Blocked Commands</span>
                  <span class="setting-key">code-for-ibmi-bridge.security.customBlockedCommands</span>
                </div>
                <div class="setting-desc">Commands matching these patterns are rejected immediately regardless of --confirm or modal approval.</div>
              </div>
              <span id="count-blocked" class="count-badge">${(data.secConfig.customBlockedCommands || []).length} rules</span>
            </div>
            <textarea id="textarea-blocked" spellcheck="false" placeholder="PWRDWNSYS&#10;ENDSBS&#10;^RSTLIB\b">${blockedCmds}</textarea>
          </div>

          <div class="setting-row stacked" data-setting-row="allowedCommands">
            <div class="rule-header">
              <div class="setting-meta">
                <div class="setting-title-row">
                  <span class="setting-title">Allowed Commands Whitelist</span>
                  <span class="setting-key">code-for-ibmi-bridge.security.allowedCommands</span>
                </div>
                <div class="setting-desc">Commands matching these entries bypass built-in destructive pattern prompts.</div>
              </div>
              <span id="count-allowed" class="count-badge">${(data.secConfig.allowedCommands || []).length} rules</span>
            </div>
            <textarea id="textarea-allowed" spellcheck="false" placeholder="DLTSPLF *SELECT&#10;CLRPFM FILE(QTEMP/*)">${allowedCmds}</textarea>
          </div>

          <div class="setting-row stacked" data-setting-row="customPromptCommands">
            <div class="rule-header">
              <div class="setting-meta">
                <div class="setting-title-row">
                  <span class="setting-title">Additional Prompt-Required Commands</span>
                  <span class="setting-key">code-for-ibmi-bridge.security.customPromptCommands</span>
                </div>
                <div class="setting-desc">Extra commands or regex patterns that always require explicit confirmation before running.</div>
              </div>
              <span id="count-promptcmds" class="count-badge">${(data.secConfig.customPromptCommands || []).length} rules</span>
            </div>
            <textarea id="textarea-promptcmds" spellcheck="false" placeholder="ENDJOB&#10;CHGSYSVAL">${promptCmds}</textarea>
          </div>
        </div>
      </section>
    </div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();

    let latestState = ${initialJson};
    let savedSnapshot = extractEditableSnapshot(latestState);
    let pendingSnapshot = null;
    let isSavingUi = false;
    let hasUnsavedChanges = false;

    const validTabs = ['server', 'cli', 'security', 'commands'];
    const persistedState = vscode.getState() || {};
    let currentTab = (persistedState.activeTab && validTabs.includes(persistedState.activeTab))
      ? persistedState.activeTab
      : 'server';

    function extractEditableSnapshot(d) {
      const s = (d && d.secConfig) ? d.secConfig : {};
      return {
        autoStart: Boolean(d.autoStart),
        port: Number(d.configuredPort) || 0,
        logCommands: Boolean(d.logCommands),
        cliMode: d.cliMode || 'auto',
        promptOnMissingNpm: Boolean(d.promptOnMissingNpm),
        generateAgentDoc: Boolean(d.generateAgentDoc),
        requireCliClient: s.requireCliClient !== false,
        enableActionInspection: Boolean(s.enableActionInspection),
        promptTimeoutSeconds: Number(s.promptTimeoutSeconds ?? 60),
        policy: s.policy || 'prompt',
        sqlPolicy: s.sqlPolicy || 'select-only',
        clPolicy: s.clPolicy || 'prompt',
        deployPolicy: s.deployPolicy || 'prompt',
        qshPolicy: s.qshPolicy || 'block',
        pasePolicy: s.pasePolicy || 'block',
        customBlockedCommands: Array.isArray(s.customBlockedCommands) ? s.customBlockedCommands : [],
        allowedCommands: Array.isArray(s.allowedCommands) ? s.allowedCommands : [],
        customPromptCommands: Array.isArray(s.customPromptCommands) ? s.customPromptCommands : []
      };
    }

    function parseLines(text) {
      return String(text || '').split('\\n').map(v => v.trim()).filter(Boolean);
    }

    function readCurrentForm() {
      const portRaw = parseInt(document.getElementById('input-port').value, 10);
      const timeoutRaw = parseInt(document.getElementById('input-timeout').value, 10);
      return {
        autoStart: document.getElementById('check-autostart').checked,
        port: Number.isNaN(portRaw) ? 0 : portRaw,
        logCommands: document.getElementById('check-logcommands').checked,
        cliMode: document.getElementById('select-climode').value,
        promptOnMissingNpm: document.getElementById('check-prompt-npm').checked,
        generateAgentDoc: document.getElementById('check-generate-agent-doc').checked,
        requireCliClient: document.getElementById('check-require-cli').checked,
        enableActionInspection: document.getElementById('check-actioninsp').checked,
        promptTimeoutSeconds: Number.isNaN(timeoutRaw) ? 60 : timeoutRaw,
        policy: document.getElementById('select-policy').value,
        sqlPolicy: document.getElementById('select-sql').value,
        clPolicy: document.getElementById('select-cl').value,
        deployPolicy: document.getElementById('select-deploy').value,
        qshPolicy: document.getElementById('select-qsh').value,
        pasePolicy: document.getElementById('select-pase').value,
        customBlockedCommands: parseLines(document.getElementById('textarea-blocked').value),
        allowedCommands: parseLines(document.getElementById('textarea-allowed').value),
        customPromptCommands: parseLines(document.getElementById('textarea-promptcmds').value)
      };
    }

    function applyFormValues(snap) {
      const setVal = (id, val) => { const el = document.getElementById(id); if (el && document.activeElement !== el) el.value = val; };
      const setCheck = (id, val) => { const el = document.getElementById(id); if (el && document.activeElement !== el) el.checked = Boolean(val); };

      setCheck('check-autostart', snap.autoStart);
      setVal('input-port', snap.port);
      setCheck('check-logcommands', snap.logCommands);
      setVal('select-climode', snap.cliMode);
      setCheck('check-prompt-npm', snap.promptOnMissingNpm);
      setCheck('check-generate-agent-doc', snap.generateAgentDoc);
      setCheck('check-require-cli', snap.requireCliClient);
      setCheck('check-actioninsp', snap.enableActionInspection);
      setVal('input-timeout', snap.promptTimeoutSeconds);
      setVal('select-policy', snap.policy);
      setVal('select-sql', snap.sqlPolicy);
      setVal('select-cl', snap.clPolicy);
      setVal('select-deploy', snap.deployPolicy);
      setVal('select-qsh', snap.qshPolicy);
      setVal('select-pase', snap.pasePolicy);
      setVal('textarea-blocked', (snap.customBlockedCommands || []).join('\\n'));
      setVal('textarea-allowed', (snap.allowedCommands || []).join('\\n'));
      setVal('textarea-promptcmds', (snap.customPromptCommands || []).join('\\n'));

      updateRuleCounts();
      refreshDirtyState();
    }

    function arraysEqual(a, b) {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
      }
      return true;
    }

    function updateRuleCounts() {
      const pairs = [
        ['textarea-blocked', 'count-blocked'],
        ['textarea-allowed', 'count-allowed'],
        ['textarea-promptcmds', 'count-promptcmds']
      ];
      for (const [taId, badgeId] of pairs) {
        const ta = document.getElementById(taId);
        const badge = document.getElementById(badgeId);
        if (ta && badge) {
          const count = parseLines(ta.value).length;
          badge.textContent = count + (count === 1 ? ' rule' : ' rules');
        }
      }
    }

    function refreshDirtyState() {
      const current = readCurrentForm();
      let dirty = false;

      for (const key of Object.keys(savedSnapshot)) {
        const curVal = current[key];
        const savedVal = savedSnapshot[key];
        const changed = Array.isArray(curVal)
          ? !arraysEqual(curVal, savedVal || [])
          : curVal !== savedVal;

        if (changed) dirty = true;
        const row = document.querySelector('[data-setting-row="' + key + '"]');
        if (row) {
          row.classList.toggle('is-modified', changed);
        }
      }

      hasUnsavedChanges = dirty;
      const saveBtn = document.getElementById('btn-save-all');
      const discardBtn = document.getElementById('btn-discard');
      const dirtyLabel = document.getElementById('header-dirty-label');

      if (saveBtn) {
        saveBtn.disabled = !dirty || isSavingUi;
        if (!isSavingUi) saveBtn.textContent = 'Save Changes';
      }
      if (discardBtn) discardBtn.style.display = (dirty && !isSavingUi) ? 'inline-flex' : 'none';
      if (dirtyLabel) dirtyLabel.classList.toggle('visible', dirty && !isSavingUi);
    }

    function openTab(tabId) {
      if (!validTabs.includes(tabId)) tabId = 'server';
      currentTab = tabId;
      try {
        const s = vscode.getState() || {};
        vscode.setState({ ...s, activeTab: tabId });
      } catch (e) {}

      document.querySelectorAll('.tab-pane').forEach(el => el.classList.remove('active'));
      document.querySelectorAll('.tab-btn').forEach(el => el.classList.remove('active'));

      const target = document.getElementById('tab-' + tabId);
      if (target) target.classList.add('active');
      const btn = document.querySelector('.tab-btn[data-tab="' + tabId + '"]');
      if (btn) btn.classList.add('active');
    }

    document.querySelectorAll('.tab-btn').forEach(btn => {
      btn.addEventListener('click', () => openTab(btn.getAttribute('data-tab')));
    });
    openTab(currentTab);

    document.querySelectorAll('input, select, textarea').forEach(el => {
      if (el.id === 'token-display') return;
      el.addEventListener('input', () => {
        updateRuleCounts();
        refreshDirtyState();
      });
      el.addEventListener('change', () => {
        updateRuleCounts();
        refreshDirtyState();
      });
    });

    function saveAllSettings() {
      if (!hasUnsavedChanges || isSavingUi) return;
      const f = readCurrentForm();
      pendingSnapshot = f;
      isSavingUi = true;
      const saveBtn = document.getElementById('btn-save-all');
      const discardBtn = document.getElementById('btn-discard');
      if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.textContent = 'Saving...';
      }
      if (discardBtn) discardBtn.style.display = 'none';

      const settings = {
        'code-for-ibmi-bridge.autoStart': f.autoStart,
        'code-for-ibmi-bridge.port': f.port,
        'code-for-ibmi-bridge.logCommands': f.logCommands,
        'code-for-ibmi-bridge.cliMode': f.cliMode,
        'code-for-ibmi-bridge.promptOnMissingNpm': f.promptOnMissingNpm,
        'code-for-ibmi-bridge.generateAgentDoc': f.generateAgentDoc,
        'code-for-ibmi-bridge.security.requireCliClient': f.requireCliClient,
        'code-for-ibmi-bridge.security.enableActionInspection': f.enableActionInspection,
        'code-for-ibmi-bridge.security.promptTimeoutSeconds': f.promptTimeoutSeconds,
        'code-for-ibmi-bridge.security.policy': f.policy,
        'code-for-ibmi-bridge.security.sqlPolicy': f.sqlPolicy,
        'code-for-ibmi-bridge.security.clPolicy': f.clPolicy,
        'code-for-ibmi-bridge.security.deployPolicy': f.deployPolicy,
        'code-for-ibmi-bridge.security.qshPolicy': f.qshPolicy,
        'code-for-ibmi-bridge.security.pasePolicy': f.pasePolicy,
        'code-for-ibmi-bridge.security.customBlockedCommands': f.customBlockedCommands,
        'code-for-ibmi-bridge.security.allowedCommands': f.allowedCommands,
        'code-for-ibmi-bridge.security.customPromptCommands': f.customPromptCommands
      };

      vscode.postMessage({ command: 'saveAllSettings', settings });
    }

    document.getElementById('btn-save-all').addEventListener('click', saveAllSettings);
    document.getElementById('btn-discard').addEventListener('click', () => applyFormValues(savedSnapshot));

    window.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveAllSettings();
      }
    });

    function post(command, extra = {}) {
      vscode.postMessage({ command, ...extra });
    }

    document.getElementById('btn-start-server').addEventListener('click', () => post('startServer'));
    document.getElementById('btn-stop-server').addEventListener('click', () => post('stopServer'));
    document.getElementById('btn-restart-server').addEventListener('click', () => post('restartServer'));
    document.getElementById('btn-open-output').addEventListener('click', () => post('showOutput'));
    document.getElementById('btn-reset-token').addEventListener('click', () => post('resetToken'));
    document.getElementById('btn-install-npm').addEventListener('click', () => post('installNpmCli'));
    document.getElementById('btn-generate-agent-doc').addEventListener('click', () => post('generateAgentDoc'));

    document.getElementById('btn-toggle-token').addEventListener('click', () => {
      const input = document.getElementById('token-display');
      const btn = document.getElementById('btn-toggle-token');
      if (input.type === 'password') {
        input.type = 'text';
        btn.textContent = 'Hide';
      } else {
        input.type = 'password';
        btn.textContent = 'Reveal';
      }
    });

    document.getElementById('btn-copy-token').addEventListener('click', () => {
      post('copyText', { text: latestState.token || '', label: 'Authentication Token' });
    });

    document.getElementById('btn-copy-statepath').addEventListener('click', () => {
      post('copyText', { text: '~/.codefori/bridge.json', label: 'Discovery State Path' });
    });

    document.getElementById('btn-copy-fallback').addEventListener('click', () => {
      let cmd = 'codefori status';
      if (latestState.activeMethod !== 'npm' && latestState.fallbackScript) {
        const script = String(latestState.fallbackScript).replace(/\\\\/g, '/');
        cmd = 'sh "' + script + '" status';
      }
      post('copyText', { text: cmd, label: 'CLI Status Command' });
    });

    document.getElementById('btn-copy-path').addEventListener('click', () => {
      post('copyText', { text: 'export PATH="$HOME/.codefori/bin:$PATH"', label: 'PATH Export' });
    });

    document.getElementById('btn-copy-env').addEventListener('click', () => {
      const cmd = 'export CODEFORI_HOST=' + (latestState.host || '127.0.0.1')
        + ' CODEFORI_PORT=' + (latestState.port || 0)
        + ' CODEFORI_TOKEN=' + (latestState.token || '');
      post('copyText', { text: cmd, label: 'CLI Environment Export' });
    });

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (msg.command === 'savedAll') {
        isSavingUi = false;
        if (pendingSnapshot) {
          savedSnapshot = pendingSnapshot;
          pendingSnapshot = null;
        }
        hasUnsavedChanges = false;
        const saveBtn = document.getElementById('btn-save-all');
        const savedInd = document.getElementById('header-save-indicator');
        if (saveBtn) saveBtn.textContent = 'Save Changes';
        if (savedInd) {
          savedInd.classList.add('visible');
          setTimeout(() => savedInd.classList.remove('visible'), 2200);
        }
        refreshDirtyState();
      } else if (msg.command === 'saveFailed') {
        isSavingUi = false;
        pendingSnapshot = null;
        refreshDirtyState();
      } else if (msg.command === 'syncState' && msg.data) {
        const d = msg.data;
        latestState = d;
        if (!isSavingUi) {
          savedSnapshot = extractEditableSnapshot(d);
          if (!hasUnsavedChanges) {
            applyFormValues(savedSnapshot);
          }
        }

        const badge = document.getElementById('badge-status');
        const statusText = document.getElementById('status-text');
        if (badge && statusText) {
          badge.className = 'status-pill ' + (d.isRunning ? 'running' : 'stopped');
          statusText.textContent = d.isRunning ? ('Running · ' + d.host + ':' + d.port) : 'Stopped';
        }

        const lifecycleTitle = document.getElementById('server-lifecycle-title');
        const lifecycleDesc = document.getElementById('server-lifecycle-desc');
        if (lifecycleTitle) lifecycleTitle.textContent = d.isRunning ? 'Bridge Server Active' : 'Bridge Server Stopped';
        if (lifecycleDesc) lifecycleDesc.textContent = d.isRunning ? ('Listening on http://' + d.host + ':' + d.port) : 'Not listening';

        document.getElementById('btn-stop-server').style.display = d.isRunning ? 'inline-flex' : 'none';
        document.getElementById('btn-restart-server').style.display = d.isRunning ? 'inline-flex' : 'none';
        document.getElementById('btn-start-server').style.display = !d.isRunning ? 'inline-flex' : 'none';

        const tokenInput = document.getElementById('token-display');
        if (tokenInput) tokenInput.value = d.token || '';

        const kvNpm = document.getElementById('kv-npm');
        const kvCli = document.getElementById('kv-globalcli');
        const kvActive = document.getElementById('kv-activeclient');
        const scriptDisplay = document.getElementById('script-path-display');
        if (kvNpm) kvNpm.textContent = d.isNpm ? 'Detected' : 'Not detected';
        if (kvCli) kvCli.textContent = d.isCli ? 'Installed' : 'Not installed';
        if (kvActive) kvActive.textContent = d.activeMethod === 'npm' ? '@rishabkshk/codefori-cli' : 'codefori.sh (Git Bash / POSIX)';
        if (scriptDisplay) scriptDisplay.textContent = d.fallbackScript || '';
      }
    });
  </script>
</body>
</html>`;
  }
}

function getNonce(): string {
  let text = '';
  const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) {
    text += possible.charAt(Math.floor(Math.random() * possible.length));
  }
  return text;
}

function escapeHtml(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
