import * as vscode from 'vscode';
import { BridgeServer } from '../server/httpServer';
import { SecurityConfig } from '../security/guardrail';

export class BridgeSidebarProvider implements vscode.TreeDataProvider<BridgeTreeItem> {
  private _onDidChangeTreeData = new vscode.EventEmitter<BridgeTreeItem | undefined | null | void>();
  readonly onDidChangeTreeData: vscode.Event<BridgeTreeItem | undefined | null | void> = this._onDidChangeTreeData.event;

  constructor(
    private bridgeServer: BridgeServer | undefined,
    private getSecurityConfig: () => SecurityConfig,
    private getEffectiveCliMode: (npmInstalled: boolean, cliGlobalInstalled?: boolean) => { mode: string; activeMethod: string },
    private checkNpmInstalled: () => Promise<boolean>,
    private checkCodeforiGlobalInstalled?: () => Promise<boolean>
  ) {}

  public refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  public getTreeItem(element: BridgeTreeItem): vscode.TreeItem {
    return element;
  }

  public async getChildren(element?: BridgeTreeItem): Promise<BridgeTreeItem[]> {
    if (!element) {
      return this.getRootItems();
    }

    if (element.contextValue === 'security-group') {
      return this.getSecurityPolicyItems();
    }

    return [];
  }

  private async getRootItems(): Promise<BridgeTreeItem[]> {
    const isRunning = this.bridgeServer?.isRunning() ?? false;
    const port = this.bridgeServer?.getPort() ?? 0;
    const host = this.bridgeServer?.getHost() ?? '127.0.0.1';
    const configuredPort = vscode.workspace.getConfiguration('code-for-ibmi-bridge').get<number>('port', 0);

    const isNpm = await this.checkNpmInstalled();
    const isCli = isNpm && this.checkCodeforiGlobalInstalled
      ? await this.checkCodeforiGlobalInstalled()
      : false;
    const { mode, activeMethod } = this.getEffectiveCliMode(isNpm, isCli);

    const sec = this.getSecurityConfig();
    const sqlPolicy = sec.sqlPolicy ?? 'select-only';
    const destructivePolicy = sec.policy ?? 'prompt';
    const secSummary = `SQL: ${sqlPolicy} · Destructive: ${destructivePolicy}`;

    const serverTooltip = new vscode.MarkdownString(
      isRunning
        ? `**Bridge Server Running**\n\nEndpoint: \`http://${host}:${port}\`\n\nConfigured Port: \`${configuredPort || 'Auto (ephemeral)'}\`\n\nClick to view status & quick actions.`
        : `**Bridge Server Stopped**\n\nConfigured Port: \`${configuredPort || 'Auto (ephemeral)'}\`\n\nUse the inline Play button or click to start.`
    );

    const cliTooltip = new vscode.MarkdownString(
      `**CLI Client**\n\nActive Method: \`${activeMethod === 'npm' ? 'npm (@rishabkshk/codefori-cli)' : 'Git Bash / POSIX (codefori.sh)'}\`\n\nConfigured Mode: \`${mode}\`\n\nNode.js / npm detected: \`${isNpm ? 'Yes' : 'No'}\`\n\nClick to copy CLI status command.`
    );

    const secTooltip = new vscode.MarkdownString(
      [
        '**Security Guardrails**',
        `- Destructive: \`${sec.policy}\``,
        `- SQL: \`${sec.sqlPolicy}\``,
        `- CL: \`${sec.clPolicy}\``,
        `- Deploy: \`${sec.deployPolicy}\``,
        `- QSH: \`${sec.qshPolicy}\``,
        `- PASE: \`${sec.pasePolicy}\``,
        `- Official CLI Required: \`${sec.requireCliClient ? 'Yes' : 'No'}\``
      ].join('\n')
    );

    const items: BridgeTreeItem[] = [
      new BridgeTreeItem(
        'Server',
        vscode.TreeItemCollapsibleState.None,
        isRunning ? 'server-running' : 'server-stopped',
        new vscode.ThemeIcon(
          isRunning ? 'pass-filled' : 'circle-slash',
          isRunning
            ? new vscode.ThemeColor('testing.iconPassed')
            : new vscode.ThemeColor('testing.iconFailed')
        ),
        isRunning ? `Running · ${host}:${port}` : 'Stopped',
        { command: 'codeForIBMiBridge.showStatus', title: 'Show Bridge Status' },
        serverTooltip
      ),
      new BridgeTreeItem(
        'CLI Client',
        vscode.TreeItemCollapsibleState.None,
        'cli-status',
        new vscode.ThemeIcon(activeMethod === 'npm' ? 'package' : 'terminal-bash'),
        `${activeMethod === 'npm' ? 'npm' : 'codefori.sh'} (${mode})`,
        { command: 'codeForIBMiBridge.copyCurlCommand', title: 'Copy CLI Command' },
        cliTooltip
      ),
      new BridgeTreeItem(
        'Security Policies',
        vscode.TreeItemCollapsibleState.Collapsed,
        'security-group',
        new vscode.ThemeIcon('shield'),
        secSummary,
        undefined,
        secTooltip
      ),
      new BridgeTreeItem(
        'Agent Instructions',
        vscode.TreeItemCollapsibleState.None,
        'agent-doc',
        new vscode.ThemeIcon('book'),
        'AGENTS.md',
        { command: 'codeForIBMiBridge.generateAgentDoc', title: 'Generate / Update AGENTS.md' },
        'Generate or update AI coding agent instructions (AGENTS.md) in workspace'
      )
    ];

    if (isNpm && !isCli) {
      items.push(
        new BridgeTreeItem(
          'Install CLI via npm',
          vscode.TreeItemCollapsibleState.None,
          'install-npm',
          new vscode.ThemeIcon('cloud-download'),
          '@rishabkshk/codefori-cli',
          { command: 'codeForIBMiBridge.installNpmCli', title: 'Install CLI via npm' },
          'Install @rishabkshk/codefori-cli globally'
        )
      );
    }

    items.push(
      new BridgeTreeItem(
        'Bridge Settings',
        vscode.TreeItemCollapsibleState.None,
        'open-settings',
        new vscode.ThemeIcon('sliders'),
        'Configure',
        { command: 'codeForIBMiBridge.openSettings', title: 'Open Bridge Settings' },
        'Open Code for IBM i Bridge settings page'
      )
    );

    return items;
  }

  private getSecurityPolicyItems(): BridgeTreeItem[] {
    const sec = this.getSecurityConfig();

    const entries: Array<{ id: string; label: string; value: string; icon: string; desc: string }> = [
      { id: 'policy', label: 'Destructive', value: sec.policy ?? 'prompt', icon: 'warning', desc: 'Destructive CL & SQL patterns' },
      { id: 'sqlPolicy', label: 'SQL', value: sec.sqlPolicy ?? 'select-only', icon: 'database', desc: 'SQL statement execution (/run-sql)' },
      { id: 'clPolicy', label: 'CL Commands', value: sec.clPolicy ?? 'prompt', icon: 'terminal', desc: 'Direct CL commands (/run-cl)' },
      { id: 'deployPolicy', label: 'Deploy', value: sec.deployPolicy ?? 'prompt', icon: 'cloud-upload', desc: 'Workspace IFS deployments' },
      { id: 'qshPolicy', label: 'QSH Shell', value: sec.qshPolicy ?? 'block', icon: 'terminal-bash', desc: 'QSH shell commands & actions' },
      { id: 'pasePolicy', label: 'PASE Shell', value: sec.pasePolicy ?? 'block', icon: 'terminal-powershell', desc: 'PASE shell commands & actions' }
    ];

    return entries.map((entry) => new BridgeTreeItem(
      entry.label,
      vscode.TreeItemCollapsibleState.None,
      `sec-${entry.id}`,
      new vscode.ThemeIcon(entry.icon),
      entry.value,
      {
        command: 'codeForIBMiBridge.configureSecurity',
        title: `Configure ${entry.label} Policy`,
        arguments: [entry.id]
      },
      `${entry.desc} (Current: ${entry.value}). Click to change.`
    ));
  }
}

export class BridgeTreeItem extends vscode.TreeItem {
  constructor(
    public readonly label: string,
    public readonly collapsibleState: vscode.TreeItemCollapsibleState,
    public readonly contextValue: string,
    public readonly iconPath?: vscode.ThemeIcon,
    public readonly description?: string,
    public readonly command?: vscode.Command,
    tooltip?: string | vscode.MarkdownString
  ) {
    super(label, collapsibleState);
    this.contextValue = contextValue;
    this.iconPath = iconPath;
    this.description = description;
    this.command = command;
    if (tooltip) {
      this.tooltip = tooltip;
    }
  }
}
