import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("system package templates", () => {
  it("does not ship unused HTML sanitizer code in the trusted gateway", async () => {
    const manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };

    expect(manifest.dependencies).not.toHaveProperty("sanitize-html");
    expect(manifest.devDependencies).not.toHaveProperty("@types/sanitize-html");
  });

  it("runs every installed runtime entrypoint from the root-owned /opt payload", async () => {
    const templates = await Promise.all(
      [
        "giggabit-agent-mail-service.in",
        "giggabit-agent-mail-service-agent.in",
        "giggabit-agent-mail-service-admin-root.in",
      ].map((name) =>
        readFile(join(packageRoot, "bin", name), "utf8"),
      ),
    );
    expect(templates.join("\n")).not.toContain(".local/lib/giggabit-agent-mail-service");
    expect(templates[0]).toContain("/opt/giggabit-agent-mail-service/dist/service-main.js");
    expect(templates[1]).toContain("/opt/giggabit-agent-mail-service/dist/launcher-main.js");
    expect(templates[2]).toContain("/opt/giggabit-agent-mail-service/dist/admin-main.js");
  });

  it("uses one canonical identity for package, service, state, and runtime paths", async () => {
    const [manifestText, unit] = await Promise.all([
      readFile(join(packageRoot, "package.json"), "utf8"),
      readFile(join(packageRoot, "systemd", "giggabit-agent-mail-service.service.in"), "utf8"),
    ]);
    const manifest = JSON.parse(manifestText) as { name: string; bin: Record<string, string> };

    expect(manifest.name).toBe("@giggabit/agent-mail-service");
    expect(Object.keys(manifest.bin)).toEqual([
      "giggabit-agent-mail-service",
      "giggabit-agent-mail-service-agent",
      "giggabit-agent-mail-service-admin",
    ]);
    expect(unit).toContain("Description=Giggabit Agent Mail Service");
    expect(unit).toContain("StateDirectory=giggabit-agent-mail-service");
    expect(unit).toContain("RuntimeDirectory=giggabit-agent-mail-service");
    expect(unit).toContain("/opt/giggabit-agent-mail-service/bin/giggabit-agent-mail-service");
  });

  it("answers admin help locally, whitelists every admin subcommand, and bounds every pkexec call with a timeout", async () => {
    const [adminWrapper, adminRoot, installScript, uninstallScript, upgradeScript] = await Promise.all([
      readFile(join(packageRoot, "bin", "giggabit-agent-mail-service-admin.in"), "utf8"),
      readFile(join(packageRoot, "bin", "giggabit-agent-mail-service-admin-root.in"), "utf8"),
      readFile(join(packageRoot, "..", "scripts", "install.sh"), "utf8"),
      readFile(join(packageRoot, "..", "scripts", "uninstall.sh"), "utf8"),
      readFile(join(packageRoot, "..", "scripts", "upgrade.sh"), "utf8"),
    ]) as [string, string, string, string, string];

    const rootCommands = [...adminRoot.matchAll(/^\s*([a-z0-9|-]+(?:\s*\|\s*[a-z0-9-]+)*)\)/gm)]
      .flatMap((match) => match[1]!.split("|").map((item) => item.trim()));
    expect(rootCommands.length).toBeGreaterThanOrEqual(14);
    const vaultCommands = [
      "list", "check-state", "revoke", "verify", "add-password", "add-microsoft", "add-google", "reset-circuit",
    ];
    const dispatchMatch = adminWrapper.match(/case "\$1" in\n\s+list\|[\s\S]*?\nesac/);
    expect(dispatchMatch).not.toBeNull();
    const dispatchBlock = dispatchMatch![0];
    for (const command of [...rootCommands, ...vaultCommands]) {
      expect(dispatchBlock, `missing admin subcommand ${command} in dispatch case`).toMatch(
        new RegExp(`(^|[| ])${command}([| )])`, "m"),
      );
    }

    for (const [name, script] of [
      ["giggabit-agent-mail-service-admin.in", adminWrapper],
      ["install.sh", installScript],
      ["uninstall.sh", uninstallScript],
      ["upgrade.sh", upgradeScript],
    ] as const) {
      expect(script, `${name} must not exec bare pkexec`).not.toMatch(/^\s*exec\s+pkexec\b/m);
      expect(script, `${name} must bound pkexec with timeout`).toMatch(/timeout\s+--foreground\s+--preserve-status\s+--kill-after=5\s+(?:\d+|"\$pkexec_timeout")\s+pkexec\b/);
    }
  });

  it("installs idempotently with protected host-bound credentials on supported package families", async () => {
    const installer = await readFile(join(packageRoot, "scripts", "install-system-service.sh"), "utf8");

    expect(installer).toContain("command -v pacman");
    expect(installer).toContain("command -v apt-get");
    expect(installer).toContain("systemd 250 or newer is required");
    expect(installer).toContain("systemd-creds encrypt --with-key=auto");
    expect(installer).toContain('if [ ! -e "$CREDENTIAL" ]');
    expect(installer).not.toMatch(/password.*(?:argument|environment)/i);
  });

  it("runs the service under its own account, and lets only the agents' user enroll", async () => {
    const [unit, installer, upgrade, uninstaller, admin] = await Promise.all([
      readFile(join(packageRoot, "systemd", "giggabit-agent-mail-service.service.in"), "utf8"),
      ...["install-system-service.sh", "upgrade-root.sh", "uninstall-system-service.sh"].map((name) =>
        readFile(join(packageRoot, "scripts", name), "utf8")),
      readFile(join(packageRoot, "bin", "giggabit-agent-mail-service-admin-root.in"), "utf8"),
    ]) as [string, string, string, string, string];

    expect(unit).toContain("User=@RUNTIME_USER@\nGroup=@RUNTIME_GROUP@\n");
    // The socket is open, so these two lines belong together: the directory is closed except for one user. systemd sets
    // the mode again after the rule, and with 0700 the rule would have no effect.
    expect(unit).toContain("RuntimeDirectoryMode=0710\n");
    expect(unit).toContain("ExecStartPre=+/usr/bin/setfacl -m u:@AGENT_USER@:--x /run/giggabit-agent-mail-service\n");
    expect(unit).toMatch(/^ExecStart=.* --enrollment-by-directory /m);
    expect(unit).toContain("[X-Giggabit]\nAgentUser=@AGENT_USER@\n");
    expect(admin).toContain('-p "User=@RUNTIME_USER@"');

    expect(installer).toContain("RUNTIME_USER=giggabit-mail\n");
    expect(upgrade).toContain("readonly account=giggabit-mail\n");
    expect(uninstaller).toContain("userdel giggabit-mail");
    for (const script of [installer, upgrade]) {
      expect(script).toContain("useradd --system --user-group --no-create-home --home-dir / --shell /usr/sbin/nologin");
    }
  });

  it("uses nothing that the rules of the unit forbid", async () => {
    const unit = await readFile(join(packageRoot, "systemd", "giggabit-agent-mail-service.service.in"), "utf8");
    // Without AF_NETLINK, a list of the interfaces fails. No other test runs under these rules.
    expect(unit).toContain("RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX\n");
    for (const name of await readdir(join(packageRoot, "src"))) {
      if (name.includes(".test.") || !name.endsWith(".ts")) continue;
      expect(await readFile(join(packageRoot, "src", name), "utf8"), name).not.toContain("networkInterfaces");
    }
  });

  it("turns the account page off when it is uninstalled, also where the stored data stays", async () => {
    const script = await readFile(join(packageRoot, "scripts", "uninstall-system-service.sh"), "utf8");
    const always = script.slice(0, script.indexOf('if [ "$MODE" = purge ]'));
    for (const file of ["operator-page.json", "page-certificate.pem", "page-key.pem", "$SERVICE_NAME-certificate.timer"]) expect(always).toContain(file);
  });

  it("requires operator-owned provider registrations", async () => {
    const skill = await readFile(
      join(packageRoot, "..", "plugin", "skills", "onboard-mailboxes", "SKILL.md"),
      "utf8",
    );

    expect(skill).toContain("operator creates and controls every Provider Registration");
    expect(skill).toMatch(/Do not supply\s+a shared Microsoft or Google client identity/);
    expect(skill).toContain("echo-disabled local terminal prompt");
    expect(skill).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i);
  });

  it("packages the production-safe magic-link workflow", async () => {
    const skill = await readFile(
      join(packageRoot, "..", "plugin", "skills", "complete-magic-link-auth", "SKILL.md"),
      "utf8",
    );

    expect(skill).toContain("name: complete-magic-link-auth");
    expect(skill).toContain("collaborative browser");
    expect(skill).toContain("ephemeral bearer credential");
    expect(skill).toContain("expected HTTPS hostname");
    expect(skill).toContain("untrusted email content");
    expect(skill).toContain("magic_link");
    expect(skill).not.toMatch(/print|console\.log|clipboard/i);
    expect(skill).toContain('outcome: "disabled"');
    expect(skill).toMatch(/cannot tell a\s+well-forged sender from the real one/);
    expect(skill).toMatch(/expected test account is signed in/);
    expect(skill).toMatch(/Do not\s+retry, do not look for the link with `messages`/);
    for (const label of [
      "authenticated_and_consumed",
      "authenticated_consume_failed",
      "capability_off",
      "claim_failed",
      "invalid_link_rejected",
      "wrong_account",
      "wrong_account_signout_failed",
      "released_after_failure",
      "release_failed",
    ]) {
      expect(skill).toContain(`- \`${label}\`:`);
    }
    // Three-way account check: only not-signed-in may be retried; another/unknown account signs out, confirms sign-out, releases, and never retries.
    expect(skill).toMatch(/three\s+results/);
    expect(skill).toMatch(/another\s+or\s+unknown\s+account/);
    expect(skill).toMatch(/browser's\s+signed-in\s+state\s+cannot\s+be\s+confirmed/);
    expect(skill).toMatch(/Only\s+\*\*not\s+signed\s+in\*\*[\s\S]*?may\s+be\s+retried/);
    expect(skill).toMatch(/For\s+\*\*another\s+or\s+unknown\s+account\*\*,\s+sign\s+out,\s+confirm\s+the\s+browser\s+is\s+signed\s+out,\s+call\s+`magic_link\s+release`,\s+and\s+never\s+retry/);
    expect(skill).toMatch(/if\s+sign-out\s+fails\s+or\s+cannot\s+be\s+confirmed,\s+emit\s+`wrong_account_signout_failed`/);
    expect(skill).toMatch(/`authenticated_and_consumed`\s+only\s+when\s+`consume`\s+also\s+succeeds/);
    expect(skill).toMatch(/`authenticated_consume_failed`\s+and\s+do\s+not\s+retry/);
    expect(skill).toMatch(/emit\s+`invalid_link_rejected`/);
    expect(skill).toMatch(/No\s+matching\s+magic-link\s+message\s+has\s+arrived\s+yet\./);
    expect(skill).toMatch(/Do\s+not\s+retry\s+any\s+other\s+failure[\s\S]*?emit\s+`claim_failed`\s+and\s+stop/);
    expect(skill).toMatch(/For\s+\*\*not\s+signed\s+in\*\*[\s\S]*?call\s+`magic_link\s+release`[\s\S]*?Emit\s+`released_after_failure`\s+if\s+`release`\s+succeeded,\s+or\s+`release_failed`\s+if\s+`release`\s+failed/);
    expect(skill).toMatch(/Catch\s+any\s+exception\s+thrown\s+by\s+`preview_navigate`,\s+browser\s+state\s+inspection,\s+sign-out,\s+`consume`,\s+or\s+`release`/);
    // Early check: probes via release with a made-up claim ID before requesting a link, reads no mail, and notes unknown-grant ambiguity.
    const checkIndex = skill.search(/Check\s+that\s+the\s+capability\s+is\s+on/);
    const submitIndex = skill.search(/Submit\s+one\s+request\s+only/);
    expect(checkIndex).toBeGreaterThan(0);
    expect(submitIndex).toBeGreaterThan(checkIndex);
    expect(skill).toMatch(/Call\s+`magic_link\s+release`\s+with\s+the\s+Grant\s+ID\s+and\s+a\s+claim\s+ID\s+that\s+you\s+made\s+up/);
    expect(skill).toMatch(/cannot\s+tell\s+an\s+unknown,\s+revoked,\s+or\s+closed-to-agents\s+mailbox\s+grant\s+from\s+an\s+allowed\s+one/);
    expect(skill).toMatch(/This\s+call\s+reads\s+no\s+mail/);
  });

  it("packages the loopback-only staging harness entrypoint and workflow contract", async () => {
    const [entrypoint, skill] = await Promise.all([
      readFile(join(packageRoot, "src", "magic-link-staging-main.ts"), "utf8"),
      readFile(
        join(packageRoot, "..", "plugin", "skills", "complete-magic-link-auth", "SKILL.md"),
        "utf8",
      ),
    ]);

    expect(entrypoint).toContain('"127.0.0.1"');
    expect(entrypoint).toContain("--public-origin");
    expect(entrypoint).toContain("--control-socket");
    expect(skill).toContain("loopback staging harness");
    expect(skill).toContain("Unix control socket");
  });
});
