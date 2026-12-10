/* @vitest-environment jsdom */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSettingsPanel } from "../renderer/components/AgentSettingsPanel";
import { ExecutorsView } from "../renderer/views/ExecutorsView";
import { SettingsView } from "../renderer/views/SettingsView";
import { createTranslator } from "../renderer/i18n";
import {
  defaultDesktopSettings,
  normalizeLegacyDesktopSettingsPayload
} from "../renderer/settings";
import type { DesktopUiSettings } from "../renderer/types";
import type { DesktopProjectSummary } from "@planweave-ai/runtime";

const { useHostAdministrationController } = vi.hoisted(() => ({
  useHostAdministrationController: vi.fn()
}));

vi.mock("../renderer/hooks/useHostAdministrationController", () => ({
  useHostAdministrationController
}));

const settings: DesktopUiSettings = {
  runtimePath: "/tmp/project",
  planweaveHome: "",
  defaultExecutor: "",
  developerMode: false,
  appearance: "system",
  reducedMotion: false,
  language: "en",
  pinnedProjectIds: [],
  readNotificationIds: [],
  lastOpenedWorkspaceLocator: null,
  notifications: {
    autoRunFailure: true,
    graphExceptions: true,
    dirtyPrompts: true,
    fileSyncConflict: true
  },
  palette: {
    visible: {
      task: true,
      implementation: true,
      review: true
    },
    defaultBlockSet: ["implementation", "review"],
    dragHint: true
  },
  review: {
    autoAppendReviewBlock: true,
    feedbackLoop: true,
    pipelineEnabled: true,
    strictReview: true
  },
  execution: {
    tmuxMonitoring: true,
    agentTransport: "cli",
    agentHost: { kind: "native" }
  },
  windowMaterial: {
    enabled: false
  },
  layout: {
    leftSidebar: {
      collapsed: false,
      width: 280
    },
    rightSidebar: {
      collapsed: false,
      width: 300
    },
    autoRunControl: {
      position: null
    },
    collaborationScope: {
      collapsed: true,
      expandedProjectIds: []
    }
  },
  agents: {
    codex: {
      enabled: false,
      fullAccess: false,
      acp: { modeId: null, configOptions: {} }
    },
    "claude-code": {
      enabled: false,
      fullAccess: false,
      acp: { modeId: null, configOptions: {} }
    },
    opencode: {
      enabled: false,
      fullAccess: false,
      acp: { modeId: null, configOptions: {} }
    },
    pi: {
      enabled: false,
      fullAccess: false,
      acp: { modeId: null, configOptions: {} }
    }
  }
};

const projectA: DesktopProjectSummary = {
  projectId: "project-a",
  name: "Project A",
  createdAt: "2026-05-23T00:00:00.000Z",
  rootPath: "/tmp/project-a",
  workspaceRoot: "/tmp/.planweave/project-a",
  activeCanvasId: "default",
  taskCanvases: []
};

const projectB: DesktopProjectSummary = {
  projectId: "project-b",
  name: "Project B",
  createdAt: "2026-05-23T00:00:00.000Z",
  rootPath: "/tmp/project-b",
  workspaceRoot: "/tmp/.planweave/project-b",
  activeCanvasId: "default",
  taskCanvases: []
};

function hostAdministrationController() {
  return {
    status: null,
    hosts: [],
    activeProfile: null,
    loadState: "ready" as const,
    hostsLoading: false,
    hostsHasMore: false,
    hostInventoryState: "profile_missing" as const,
    credentialLifetimeDays: 180 as const,
    setCredentialLifetimeDays: vi.fn(),
    renewHostCredential: vi.fn(),
    loadMoreHosts: vi.fn(),
    busy: false,
    error: null,
    handoff: null,
    memberSetupCodeHandoff: null,
    localAgentHost: null,
    localAgentHostLoading: false,
    refresh: vi.fn().mockResolvedValue(undefined),
    refreshHosts: vi.fn().mockResolvedValue(undefined),
    saveProfile: vi.fn().mockResolvedValue(false),
    removeProfile: vi.fn().mockResolvedValue(false),
    selectProfile: vi.fn().mockResolvedValue(false),
    clearActiveProfile: vi.fn().mockResolvedValue(false),
    importCredential: vi.fn().mockResolvedValue(false),
    clearCredential: vi.fn().mockResolvedValue(false),
    copyBootstrapHandoff: vi.fn().mockResolvedValue(null),
    copyMemberSetupCode: vi.fn().mockResolvedValue(null),
    revokeHost: vi.fn().mockResolvedValue(null),
    registerLocalAgentHost: vi.fn().mockResolvedValue(null),
    repairLocalAgentHost: vi.fn().mockResolvedValue(null),
    enrollLocalAgentHost: vi.fn().mockResolvedValue(null),
    dismissHandoff: vi.fn(),
    dismissMemberSetupCodeHandoff: vi.fn(),
    clearError: vi.fn()
  };
}

function stubLayoutApis() {
  class ResizeObserverMock {
    disconnect = vi.fn();
    observe = vi.fn();
    unobserve = vi.fn();
  }
  vi.stubGlobal("ResizeObserver", ResizeObserverMock);
  Object.defineProperty(window.HTMLElement.prototype, "hasPointerCapture", {
    configurable: true,
    value: vi.fn(() => false)
  });
  Object.defineProperty(window.HTMLElement.prototype, "setPointerCapture", {
    configurable: true,
    value: vi.fn()
  });
  Object.defineProperty(window.HTMLElement.prototype, "releasePointerCapture", {
    configurable: true,
    value: vi.fn()
  });
  Object.defineProperty(window.HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn()
  });
}

function stubLocalStorage() {
  const values = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return values.size;
    },
    clear: vi.fn(() => values.clear()),
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    key: vi.fn((index: number) => Array.from(values.keys())[index] ?? null),
    removeItem: vi.fn((key: string) => {
      values.delete(key);
    }),
    setItem: vi.fn((key: string, value: string) => {
      values.set(key, value);
    })
  };
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: storage
  });
}

beforeEach(() => {
  stubLocalStorage();
  useHostAdministrationController.mockReset();
  useHostAdministrationController.mockReturnValue(hostAdministrationController());
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "localStorage");
  Reflect.deleteProperty(window, "planweaveWindow");
  Reflect.deleteProperty(window, "planweaveMcpTunnel");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("desktop renderer settings interactions", () => {
  it("defaults new task cards to implementation blocks only", () => {
    expect(defaultDesktopSettings.palette.defaultBlockSet).toEqual(["implementation"]);
    expect(defaultDesktopSettings.layout).toEqual({
      leftSidebar: {
        collapsed: false,
        width: 280
      },
      rightSidebar: {
        collapsed: false,
        width: 300
      },
      autoRunControl: {
        position: null
      },
      collaborationScope: {
        collapsed: true,
        expandedProjectIds: []
      }
    });
  });

  it("keeps the settings content inside a bounded scroll area", () => {
    stubLayoutApis();

    const { container } = render(
      <SettingsView
        agentDetectionRefreshing={false}
        agents={[]}
        graph={null}
        language="en"
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        refreshRuntimeTools={vi.fn().mockResolvedValue(undefined)}
        runtimeTools={{ tmux: { available: true, command: "tmux" } }}
        projects={[]}
        setActiveView={vi.fn()}
        settings={settings}
        t={createTranslator("en")}
        updateSettings={vi.fn()}
        updateSettingsAndWait={vi.fn().mockResolvedValue(undefined)}
      />
    );

    expect(container.querySelector('[data-slot="scroll-area"]')).toHaveClass("min-h-0", "flex-1");
    expect(container.querySelector('[data-slot="scroll-area-viewport"]')).toHaveClass(
      "h-full",
      "[overflow-anchor:none]"
    );
  });

  it("keeps one host controller across executor tabs and the enrollment dialog", async () => {
    const controllerMounts = vi.fn();
    const controller = hostAdministrationController();
    useHostAdministrationController.mockImplementation(() => {
      useEffect(() => {
        controllerMounts();
      }, []);
      return controller;
    });
    render(
      <ExecutorsView
        agentDetectionRefreshing={false}
        agents={[]}
        refreshSettings={vi.fn()}
        graph={null}
        language="en"
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        refreshRuntimeTools={vi.fn().mockResolvedValue(undefined)}
        runtimeTools={{ tmux: { available: true, command: "tmux" } }}
        projects={[]}
        setActiveView={vi.fn()}
        settings={settings}
        t={createTranslator("en")}
        updateSettings={vi.fn()}
        updateSettingsAndWait={vi.fn().mockResolvedValue(undefined)}
      />
    );
    expect(screen.getByTestId("executor-inventory")).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Executors" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: "Execution devices" }));
    expect(screen.getByTestId("host-availability")).toBeVisible();
    expect(screen.getAllByRole("button", { name: "Connect device", exact: true })).toHaveLength(1);
    expect(screen.queryByTestId("executors-local-device-setup")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Connect device", exact: true }));
    expect(await screen.findByTestId("host-admin-bootstrap")).toBeVisible();
    expect(screen.getByRole("dialog")).toHaveAccessibleName("Connect device");
    await waitFor(() => expect(controllerMounts).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole("button", { name: "Close", exact: true }));
    expect(screen.getByRole("tab", { name: "Execution devices" })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    expect(controllerMounts).toHaveBeenCalledTimes(1);
  });

  it("opens local execution settings without navigating away from the inventory", async () => {
    const refreshSettings = vi.fn();
    render(
      <ExecutorsView
        agentDetectionRefreshing={false}
        refreshSettings={refreshSettings}
        agents={[
          {
            kind: "codex",
            runnerKind: "cli",
            name: "Codex",
            command: "codex",
            versionArgs: [],
            execArgs: [],
            fullAccessArgs: [],
            installed: true,
            version: "1",
            unavailableReason: null,
            executionHost: { kind: "native" }
          }
        ]}
        graph={null}
        language="en"
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        refreshRuntimeTools={vi.fn().mockResolvedValue(undefined)}
        runtimeTools={{ tmux: { available: true, command: "tmux" } }}
        projects={[]}
        setActiveView={vi.fn()}
        settings={settings}
        t={createTranslator("en")}
        updateSettings={vi.fn()}
        updateSettingsAndWait={vi.fn().mockResolvedValue(undefined)}
      />
    );
    expect(screen.getByTestId("executor-local-row")).toHaveTextContent("Codex");
    await userEvent.click(screen.getByRole("button", { name: "Configure" }));
    expect(refreshSettings).toHaveBeenCalledOnce();
    expect(screen.getByRole("dialog")).toHaveAccessibleName("Local execution settings");
    expect(await screen.findByTestId("settings-section-agents")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Close", exact: true }));
    expect(screen.getByTestId("executor-inventory")).toBeVisible();
  });

  it("keeps Server connections and maintenance in Settings without duplicate page headings", async () => {
    stubLayoutApis();
    const requestAnimationFrameSpy = vi.spyOn(window, "requestAnimationFrame");
    render(
      <SettingsView
        agentDetectionRefreshing={false}
        agents={[]}
        graph={null}
        language="en"
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        refreshRuntimeTools={vi.fn().mockResolvedValue(undefined)}
        runtimeTools={{ tmux: { available: true, command: "tmux" } }}
        projects={[]}
        setActiveView={vi.fn()}
        settings={settings}
        t={createTranslator("en")}
        updateSettings={vi.fn()}
        updateSettingsAndWait={vi.fn().mockResolvedValue(undefined)}
      />
    );
    expect(screen.queryByTestId("settings-nav-agents")).not.toBeInTheDocument();
    const serverNav = screen.getByTestId("settings-nav-connections");
    expect(serverNav).toHaveTextContent("Server");
    await userEvent.click(serverNav);
    expect(await screen.findByTestId("server-connection-list")).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Server", exact: true })).not.toBeInTheDocument();
    expect(screen.queryByTestId("settings-server-lifecycle-block")).not.toBeInTheDocument();
    expect(screen.queryByTestId("host-administration")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Add connection", exact: true }));
    expect(screen.getByRole("dialog")).toHaveAccessibleName("Add connection");
    expect(screen.getByTestId("deployment-origin")).toBeVisible();
    expect(screen.queryByTestId("deployment-kind")).not.toBeInTheDocument();
    expect(screen.queryByTestId("settings-server-lifecycle-block")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Close", exact: true }));
    const settingsViewport = document.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]'
    );
    expect(settingsViewport).not.toBeNull();
    if (settingsViewport) settingsViewport.scrollTop = 240;
    requestAnimationFrameSpy.mockClear();
    await userEvent.click(screen.getByTestId("settings-connections-tab-maintenance"));
    expect(settingsViewport?.scrollTop).toBe(0);
    expect(requestAnimationFrameSpy).not.toHaveBeenCalled();
    expect(await screen.findByTestId("settings-server-lifecycle-block")).toBeVisible();
    expect(screen.queryByTestId("deployment-kind")).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId("settings-connections-tab-server"));
    expect(screen.getByTestId("server-connection-list")).toBeVisible();
    expect(screen.queryByTestId("settings-server-lifecycle-block")).not.toBeInTheDocument();
  });

  it("normalizes invalid legacy migration appearance and window material settings", () => {
    expect(
      normalizeLegacyDesktopSettingsPayload(
        JSON.stringify({
          appearance: "foo",
          reducedMotion: "yes",
          language: "en",
          windowMaterial: {
            enabled: "yes"
          }
        })
      )
    ).toMatchObject({
      appearance: "system",
      reducedMotion: false,
      language: "en",
      windowMaterial: {
        enabled: false
      }
    });
  });

  it("keeps valid legacy migration appearance and window material settings", () => {
    expect(
      normalizeLegacyDesktopSettingsPayload({
        appearance: "dark",
        reducedMotion: true,
        windowMaterial: {
          enabled: true
        }
      })
    ).toMatchObject({
      appearance: "dark",
      reducedMotion: true,
      windowMaterial: {
        enabled: true
      }
    });
  });

  it("ignores legacy renderer terminal preferences from migration payloads", () => {
    const loadedSettings = normalizeLegacyDesktopSettingsPayload({
      appearance: "dark",
      terminal: {
        defaultTerminalAppId: "ghostty"
      }
    });
    expect(loadedSettings).toMatchObject({
      appearance: "dark"
    });
    expect(loadedSettings).not.toHaveProperty("terminal");
  });

  it("uses default layout settings when legacy migration settings predate layout preferences", () => {
    expect(
      normalizeLegacyDesktopSettingsPayload({
        appearance: "dark",
        notifications: {
          autoRunFailure: false
        }
      })
    ).toMatchObject({
      appearance: "dark",
      notifications: {
        autoRunFailure: false
      },
      layout: defaultDesktopSettings.layout
    });
  });

  it("normalizes legacy migration layout widths and ignores invalid floating control coordinates", () => {
    const migrated = normalizeLegacyDesktopSettingsPayload({
      layout: {
        leftSidebar: {
          collapsed: "yes",
          width: -1
        },
        rightSidebar: {
          collapsed: true,
          width: 99999
        },
        autoRunControl: {
          position: {
            left: -20,
            top: "30"
          }
        }
      }
    });

    expect(migrated.layout).toEqual({
      ...defaultDesktopSettings.layout,
      rightSidebar: {
        collapsed: true,
        width: 520
      }
    });
  });

  it("clamps positive legacy migration layout widths below sidebar minimums", () => {
    expect(
      normalizeLegacyDesktopSettingsPayload({
        notifications: {
          dirtyPrompts: false
        },
        layout: {
          leftSidebar: {
            collapsed: true,
            width: 1
          },
          rightSidebar: {
            collapsed: false,
            width: 2
          }
        }
      })
    ).toMatchObject({
      notifications: {
        dirtyPrompts: false,
        autoRunFailure: true
      },
      layout: {
        leftSidebar: {
          collapsed: true,
          width: 220
        },
        rightSidebar: {
          collapsed: false,
          width: 240
        },
        autoRunControl: defaultDesktopSettings.layout.autoRunControl
      }
    });
  });

  it("deep merges valid legacy migration layout preferences with other settings", () => {
    expect(
      normalizeLegacyDesktopSettingsPayload({
        notifications: {
          autoRunFailure: false
        },
        palette: {
          visible: {
            review: false
          },
          defaultBlockSet: ["review"],
          dragHint: false
        },
        agents: {
          codex: {
            enabled: true
          }
        },
        layout: {
          leftSidebar: {
            collapsed: true,
            width: 360
          },
          autoRunControl: {
            position: {
              left: 48,
              top: 96
            }
          }
        }
      })
    ).toMatchObject({
      notifications: {
        autoRunFailure: false,
        graphExceptions: true
      },
      palette: {
        visible: {
          task: true,
          implementation: true,
          review: false
        },
        defaultBlockSet: ["review"],
        dragHint: false
      },
      agents: {
        codex: {
          enabled: true,
          fullAccess: false
        }
      },
      layout: {
        leftSidebar: {
          collapsed: true,
          width: 360
        },
        rightSidebar: defaultDesktopSettings.layout.rightSidebar,
        autoRunControl: {
          position: {
            left: 48,
            top: 96
          }
        }
      }
    });
  });

  it("renders the interface language setting as a dropdown select", async () => {
    stubLayoutApis();
    const updateSettings = vi.fn();

    render(
      <SettingsView
        agentDetectionRefreshing={false}
        agents={[]}
        graph={null}
        language="zh-CN"
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        refreshRuntimeTools={vi.fn().mockResolvedValue(undefined)}
        runtimeTools={{ tmux: { available: true, command: "tmux" } }}
        projects={[]}
        setActiveView={vi.fn()}
        settings={{ ...settings, language: "zh-CN" }}
        t={createTranslator("zh-CN")}
        updateSettings={updateSettings}
      />
    );

    expect(screen.queryByRole("switch", { name: "语言" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("combobox", { name: "语言" }));
    await userEvent.click(screen.getByRole("option", { name: "English" }));

    expect(updateSettings).toHaveBeenCalledWith({ language: "en" });
  });

  describe("PlanWeave Home", () => {
    const homeA = "/tmp/home-a";
    const homeB = "/tmp/home-b";

    function renderHomeSettings() {
      stubLayoutApis();
      const user = userEvent.setup();
      const updateSettings = vi.fn();
      const view = (planweaveHome: string) => (
        <SettingsView
          agentDetectionRefreshing={false}
          agents={[]}
          graph={null}
          language="en"
          refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
          refreshRuntimeTools={vi.fn().mockResolvedValue(undefined)}
          runtimeTools={{ tmux: { available: true, command: "tmux" } }}
          setActiveView={vi.fn()}
          settings={{ ...settings, planweaveHome }}
          t={createTranslator("en")}
          updateSettings={updateSettings}
          updateSettingsAndWait={vi.fn().mockResolvedValue(undefined)}
        />
      );
      const { rerender } = render(view(homeA));
      const field = screen.getByRole("textbox", { name: "PlanWeave Home" });
      const editHome = async (value: string) => {
        await user.click(field);
        await user.clear(field);
        if (value) await user.paste(value);
      };
      return {
        user,
        field,
        editHome,
        updateSettings,
        showConfirmedHome: (value: string) => rerender(view(value))
      };
    }

    it("cancels the draft with Escape and allows the next Enter to save once", async () => {
      const { user, field, editHome, updateSettings } = renderHomeSettings();

      await editHome(homeB);
      expect(field).toHaveValue(homeB);
      await user.keyboard("{Escape}");
      expect(updateSettings).not.toHaveBeenCalled();
      expect(field).toHaveValue(homeA);
      expect(field).not.toHaveFocus();

      await editHome(` ${homeB} `);
      await user.keyboard("{Enter}");
      expect(field).not.toHaveFocus();
      expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ planweaveHome: homeB });
    });

    it.each([
      { draft: ` ${homeB} `, saved: [{ planweaveHome: homeB }], label: "a trimmed change" },
      { draft: "", saved: [{ planweaveHome: "" }], label: "the default directory" },
      { draft: ` ${homeA} `, saved: [], label: "the unchanged directory" }
    ])("handles $label on normal blur", async ({ draft, saved }) => {
      const { user, field, editHome, updateSettings } = renderHomeSettings();

      await editHome(draft);
      expect(field).toHaveValue(draft);
      await user.tab();
      expect(field).not.toHaveFocus();
      expect(updateSettings.mock.calls).toEqual(saved.map((patch) => [patch]));
    });

    it("leaves IME key presses to the composition and cancels back to the latest confirmed Home", async () => {
      const { user, field, editHome, updateSettings, showConfirmedHome } = renderHomeSettings();
      showConfirmedHome(homeB);
      expect(field).toHaveValue(homeB);
      await editHome(homeA);

      fireEvent.keyDown(field, { key: "Enter", isComposing: true });
      fireEvent.keyDown(field, { key: "Escape", isComposing: true });
      expect(field).toHaveFocus();
      expect(field).toHaveValue(homeA);
      expect(updateSettings).not.toHaveBeenCalled();

      await user.keyboard("{Escape}");
      expect(field).toHaveValue(homeB);
      expect(updateSettings).not.toHaveBeenCalled();
    });
  });

  it("opens the MCP Tunnel settings section without persisting API keys", async () => {
    stubLayoutApis();
    Object.defineProperty(window, "planweaveMcpTunnel", {
      configurable: true,
      value: {
        getMcpTunnelStatus: vi.fn().mockResolvedValue({
          binary: {
            path: null,
            available: false,
            source: null,
            assetName: null,
            assetSha256: null,
            sha256: null,
            version: null,
            verified: false,
            error: "Tunnel client binary path is not configured."
          },
          download: {
            phase: "idle",
            assetName: null,
            error: null
          },
          localMcp: {
            phase: "stopped",
            endpoint: null,
            host: "127.0.0.1",
            port: 8787,
            pid: null,
            planweaveHome: "/Users/example/.planweave",
            planweaveHomeFromEnv: false,
            healthy: false,
            error: null
          },
          tunnel: {
            phase: "running",
            profile: "planweave-local-http",
            tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
            pid: 123,
            healthUrl: "http://127.0.0.1:58902",
            ready: true,
            error: null
          },
          config: {
            tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
            hasRuntimeApiKey: true,
            runtimeApiKeyPersistence: "persisted",
            runtimeApiKeyStorage: "available",
            autoStart: true
          },
          downloadUrl: "https://github.com/openai/tunnel-client/releases/latest",
          updatedAt: "2026-06-19T00:00:00.000Z"
        }),
        onMcpTunnelChanged: vi.fn(() => () => undefined),
        downloadTunnelClient: vi.fn(),
        setTunnelClientPath: vi.fn(),
        setTunnelAutoStart: vi.fn().mockResolvedValue(undefined),
        startLocalMcp: vi.fn(),
        stopLocalMcp: vi.fn(),
        startTunnel: vi.fn(),
        stopTunnel: vi.fn()
      }
    });

    render(
      <SettingsView
        agentDetectionRefreshing={false}
        agents={[]}
        graph={null}
        language="en"
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        refreshRuntimeTools={vi.fn().mockResolvedValue(undefined)}
        runtimeTools={{ tmux: { available: true, command: "tmux" } }}
        projects={[]}
        setActiveView={vi.fn()}
        settings={settings}
        t={createTranslator("en")}
        updateSettings={vi.fn()}
      />
    );

    await userEvent.click(screen.getByTestId("settings-nav-mcp"));

    expect(screen.getByTestId("settings-section-mcp")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "MCP Tunnel" })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Tunnel ID" })).toHaveValue(
        "tunnel_0123456789abcdef0123456789abcdef"
      )
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Runtime API key")).toHaveAttribute("placeholder", "Saved key")
    );
    expect(
      screen.getByText("A saved runtime API key will be used if this field is left blank.")
    ).toBeInTheDocument();
    expect(screen.getByText("ready")).toBeInTheDocument();
    expect(screen.getByText("Ready: http://127.0.0.1:58902")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Start tunnel when PlanWeave opens" })).toBeChecked();
    expect(screen.getByRole("link", { name: "Open release page" })).toHaveAttribute(
      "href",
      "https://github.com/openai/tunnel-client/releases/latest"
    );
    expect(window.localStorage.setItem).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining("Runtime API key")
    );
  });

  it("reports MCP tunnel status load failures instead of leaving the settings UI idle", async () => {
    stubLayoutApis();
    const setError = vi.fn();
    Object.defineProperty(window, "planweaveMcpTunnel", {
      configurable: true,
      value: {
        getMcpTunnelStatus: vi
          .fn()
          .mockRejectedValue(new Error("Invalid MCP tunnel config JSON at /tmp/config.json")),
        onMcpTunnelChanged: vi.fn(() => () => undefined),
        downloadTunnelClient: vi.fn(),
        setTunnelClientPath: vi.fn(),
        setTunnelAutoStart: vi.fn(),
        startLocalMcp: vi.fn(),
        stopLocalMcp: vi.fn(),
        startTunnel: vi.fn(),
        stopTunnel: vi.fn()
      }
    });

    render(
      <SettingsView
        agentDetectionRefreshing={false}
        agents={[]}
        graph={null}
        language="en"
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        refreshRuntimeTools={vi.fn().mockResolvedValue(undefined)}
        runtimeTools={{ tmux: { available: true, command: "tmux" } }}
        projects={[]}
        setActiveView={vi.fn()}
        setError={setError}
        settings={settings}
        t={createTranslator("en")}
        updateSettings={vi.fn()}
      />
    );

    await userEvent.click(screen.getByTestId("settings-nav-mcp"));

    await waitFor(() =>
      expect(setError).toHaveBeenCalledWith("Invalid MCP tunnel config JSON at /tmp/config.json")
    );
  });

  it("disables MCP tunnel auto-start when the runtime API key is session-only", async () => {
    stubLayoutApis();
    Object.defineProperty(window, "planweaveMcpTunnel", {
      configurable: true,
      value: {
        getMcpTunnelStatus: vi.fn().mockResolvedValue({
          binary: {
            path: null,
            available: false,
            source: null,
            assetName: null,
            assetSha256: null,
            sha256: null,
            version: null,
            verified: false,
            error: "Tunnel client binary path is not configured."
          },
          download: {
            phase: "idle",
            assetName: null,
            error: null
          },
          localMcp: {
            phase: "stopped",
            endpoint: null,
            host: "127.0.0.1",
            port: 8787,
            pid: null,
            planweaveHome: "/Users/example/.planweave",
            planweaveHomeFromEnv: false,
            healthy: false,
            error: null
          },
          tunnel: {
            phase: "stopped",
            profile: "planweave-local-http",
            tunnelId: null,
            pid: null,
            healthUrl: null,
            ready: false,
            error: null
          },
          config: {
            tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
            hasRuntimeApiKey: true,
            runtimeApiKeyPersistence: "session-only",
            runtimeApiKeyStorage: "unavailable",
            autoStart: false
          },
          downloadUrl: "https://github.com/openai/tunnel-client/releases/latest",
          updatedAt: "2026-06-19T00:00:00.000Z"
        }),
        onMcpTunnelChanged: vi.fn(() => () => undefined),
        downloadTunnelClient: vi.fn(),
        setTunnelClientPath: vi.fn(),
        setTunnelAutoStart: vi.fn(),
        startLocalMcp: vi.fn(),
        stopLocalMcp: vi.fn(),
        startTunnel: vi.fn(),
        stopTunnel: vi.fn()
      }
    });

    render(
      <SettingsView
        agentDetectionRefreshing={false}
        agents={[]}
        graph={null}
        language="en"
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        refreshRuntimeTools={vi.fn().mockResolvedValue(undefined)}
        runtimeTools={{ tmux: { available: true, command: "tmux" } }}
        projects={[]}
        setActiveView={vi.fn()}
        settings={settings}
        t={createTranslator("en")}
        updateSettings={vi.fn()}
      />
    );

    await userEvent.click(screen.getByTestId("settings-nav-mcp"));

    expect(
      await screen.findByText("Stored only for this PlanWeave process. It will not be saved.")
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Auto-start requires a runtime API key that can be restored from secure storage."
      )
    ).toBeInTheDocument();
    expect(
      screen.getByRole("switch", { name: "Start tunnel when PlanWeave opens" })
    ).toBeDisabled();
    expect(screen.getByLabelText("Runtime API key")).not.toHaveAttribute(
      "placeholder",
      "Saved key"
    );
  });

  it("lets users choose system, light, and dark appearance modes", async () => {
    stubLayoutApis();
    const updateSettings = vi.fn();
    const user = userEvent.setup();

    const { rerender } = render(
      <SettingsView
        agentDetectionRefreshing={false}
        agents={[]}
        graph={null}
        language="en"
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        refreshRuntimeTools={vi.fn().mockResolvedValue(undefined)}
        runtimeTools={{ tmux: { available: true, command: "tmux" } }}
        projects={[]}
        setActiveView={vi.fn()}
        settings={settings}
        t={createTranslator("en")}
        updateSettings={updateSettings}
      />
    );

    expect(screen.queryByRole("switch", { name: "Appearance mode" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("combobox", { name: "Appearance mode" }));
    await user.click(screen.getByRole("option", { name: "Light" }));
    expect(updateSettings).toHaveBeenCalledWith({ appearance: "light" });

    rerender(
      <SettingsView
        agentDetectionRefreshing={false}
        agents={[]}
        graph={null}
        language="en"
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        refreshRuntimeTools={vi.fn().mockResolvedValue(undefined)}
        runtimeTools={{ tmux: { available: true, command: "tmux" } }}
        projects={[]}
        setActiveView={vi.fn()}
        settings={{ ...settings, appearance: "light" }}
        t={createTranslator("en")}
        updateSettings={updateSettings}
      />
    );

    await user.click(screen.getByRole("combobox", { name: "Appearance mode" }));
    await user.click(screen.getByRole("option", { name: "Dark" }));
    expect(updateSettings).toHaveBeenCalledWith({ appearance: "dark" });

    rerender(
      <SettingsView
        agentDetectionRefreshing={false}
        agents={[]}
        graph={null}
        language="en"
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        refreshRuntimeTools={vi.fn().mockResolvedValue(undefined)}
        runtimeTools={{ tmux: { available: true, command: "tmux" } }}
        projects={[]}
        setActiveView={vi.fn()}
        settings={{ ...settings, appearance: "dark" }}
        t={createTranslator("en")}
        updateSettings={updateSettings}
      />
    );

    await user.click(screen.getByRole("combobox", { name: "Appearance mode" }));
    await user.click(screen.getByRole("option", { name: "System" }));
    expect(updateSettings).toHaveBeenCalledWith({ appearance: "system" });
  });

  it("lets users toggle enhanced window material", async () => {
    stubLayoutApis();
    const updateSettings = vi.fn();

    render(
      <SettingsView
        agentDetectionRefreshing={false}
        agents={[]}
        graph={null}
        language="en"
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        refreshRuntimeTools={vi.fn().mockResolvedValue(undefined)}
        runtimeTools={{ tmux: { available: true, command: "tmux" } }}
        projects={[]}
        setActiveView={vi.fn()}
        settings={settings}
        t={createTranslator("en")}
        updateSettings={updateSettings}
      />
    );

    await userEvent.click(screen.getByRole("switch", { name: "Enhanced window material" }));

    expect(updateSettings).toHaveBeenCalledWith({ windowMaterial: { enabled: true } });
  });

  it("disables enhanced window material when native material is unsupported", async () => {
    stubLayoutApis();
    const updateSettings = vi.fn();
    Object.defineProperty(window, "planweaveWindow", {
      configurable: true,
      value: {
        getWindowMaterialCapabilities: vi.fn().mockResolvedValue({
          platform: "linux",
          reason: "unsupported-platform",
          supported: false
        }),
        setWindowMaterial: vi.fn()
      }
    });

    render(
      <SettingsView
        agentDetectionRefreshing={false}
        agents={[]}
        graph={null}
        language="en"
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        refreshRuntimeTools={vi.fn().mockResolvedValue(undefined)}
        runtimeTools={{ tmux: { available: true, command: "tmux" } }}
        projects={[]}
        setActiveView={vi.fn()}
        settings={{ ...settings, windowMaterial: { enabled: true } }}
        t={createTranslator("en")}
        updateSettings={updateSettings}
      />
    );

    const switchControl = screen.getByRole("switch", { name: "Enhanced window material" });

    await waitFor(() => expect(switchControl).toBeDisabled());
    expect(switchControl).not.toBeChecked();
    expect(
      screen.getByText(
        "Native window material is not supported on this platform, so PlanWeave will keep solid surfaces."
      )
    ).toBeInTheDocument();
  });

  it("lets users toggle reduced motion", async () => {
    stubLayoutApis();
    const updateSettings = vi.fn();

    render(
      <SettingsView
        agentDetectionRefreshing={false}
        agents={[]}
        graph={null}
        language="en"
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        refreshRuntimeTools={vi.fn().mockResolvedValue(undefined)}
        runtimeTools={{ tmux: { available: true, command: "tmux" } }}
        projects={[]}
        setActiveView={vi.fn()}
        settings={settings}
        t={createTranslator("en")}
        updateSettings={updateSettings}
      />
    );

    await userEvent.click(screen.getByRole("switch", { name: "Reduced motion" }));

    expect(updateSettings).toHaveBeenCalledWith({ reducedMotion: true });
  });

  it("only enables tmux monitoring when the runtime tool is detected", async () => {
    stubLayoutApis();
    const refreshRuntimeTools = vi.fn().mockResolvedValue(undefined);
    const updateSettings = vi.fn();

    const { rerender } = render(
      <SettingsView
        agentDetectionRefreshing={false}
        agents={[]}
        graph={null}
        language="en"
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        refreshRuntimeTools={refreshRuntimeTools}
        runtimeTools={{ tmux: { available: false, command: "tmux" } }}
        projects={[]}
        setActiveView={vi.fn()}
        settings={settings}
        t={createTranslator("en")}
        updateSettings={updateSettings}
      />
    );

    const unavailableSwitch = screen.getByRole("switch", { name: "tmux monitoring" });
    expect(unavailableSwitch).toBeDisabled();
    expect(unavailableSwitch).not.toBeChecked();
    await userEvent.click(screen.getByRole("button", { name: "Refresh tools" }));
    expect(refreshRuntimeTools).toHaveBeenCalledTimes(1);

    rerender(
      <SettingsView
        agentDetectionRefreshing={false}
        agents={[]}
        graph={null}
        language="en"
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        refreshRuntimeTools={refreshRuntimeTools}
        runtimeTools={{ tmux: { available: true, command: "tmux" } }}
        projects={[]}
        setActiveView={vi.fn()}
        settings={{ ...settings, execution: { tmuxMonitoring: false } }}
        t={createTranslator("en")}
        updateSettings={updateSettings}
      />
    );

    await userEvent.click(screen.getByRole("switch", { name: "tmux monitoring" }));
    expect(updateSettings).toHaveBeenCalledWith({ execution: { tmuxMonitoring: true } });
  });

  it("lets the current project disable inherited global prompt policy", async () => {
    stubLayoutApis();
    const updateProjectPromptPolicy = vi.fn().mockResolvedValue(undefined);

    render(
      <SettingsView
        agentDetectionRefreshing={false}
        agents={[]}
        graph={null}
        language="en"
        projectPromptPolicy={{ includeGlobalPrompt: true }}
        selectedProject={projectA}
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        refreshRuntimeTools={vi.fn().mockResolvedValue(undefined)}
        runtimeTools={{ tmux: { available: true, command: "tmux" } }}
        projects={[]}
        setActiveView={vi.fn()}
        settings={settings}
        t={createTranslator("en")}
        updateProjectPromptPolicy={updateProjectPromptPolicy}
        updateSettings={vi.fn()}
      />
    );

    const inheritanceSwitch = screen.getByRole("switch", { name: "Inherit global prompt" });
    const inheritanceField = inheritanceSwitch.closest('[data-slot="field"]');
    const globalPromptField = screen
      .getByRole("textbox", { name: "Global Prompt" })
      .closest('[data-slot="field"]');
    const projectPromptField = screen
      .getByRole("textbox", { name: "Project Prompt" })
      .closest('[data-slot="field"]');

    expect(inheritanceField?.compareDocumentPosition(globalPromptField as Node)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );
    expect(globalPromptField?.compareDocumentPosition(projectPromptField as Node)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );
    expect(projectPromptField).toContainElement(screen.getByRole("combobox", { name: "Project" }));
    for (const field of [inheritanceField, globalPromptField, projectPromptField]) {
      expect(field).not.toHaveClass("border-b");
    }

    await userEvent.click(inheritanceSwitch);

    expect(updateProjectPromptPolicy).toHaveBeenCalledWith({ includeGlobalPrompt: false });
  });

  it("switches the project whose prompt policy is edited", async () => {
    stubLayoutApis();
    const loadProject = vi.fn().mockResolvedValue(undefined);

    render(
      <SettingsView
        agentDetectionRefreshing={false}
        agents={[]}
        graph={null}
        language="en"
        projectPromptPolicy={{ includeGlobalPrompt: true }}
        projects={[projectA, projectB]}
        selectedProject={projectA}
        loadProject={loadProject}
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        refreshRuntimeTools={vi.fn().mockResolvedValue(undefined)}
        runtimeTools={{ tmux: { available: true, command: "tmux" } }}
        setActiveView={vi.fn()}
        settings={settings}
        t={createTranslator("en")}
        updateProjectPromptPolicy={vi.fn().mockResolvedValue(undefined)}
        updateSettings={vi.fn()}
      />
    );

    await userEvent.click(screen.getByRole("combobox", { name: "Project" }));
    await userEvent.click(screen.getByRole("option", { name: "Project B" }));

    expect(loadProject).toHaveBeenCalledWith(projectB);
  });

  it("shows and saves the current project prompt without implying canvas scope", async () => {
    stubLayoutApis();
    const updateProjectPrompt = vi.fn().mockResolvedValue(true);

    render(
      <SettingsView
        agentDetectionRefreshing={false}
        agents={[]}
        graph={null}
        language="en"
        projectPromptMarkdown={"# Project Prompt\n\nVisible policy."}
        projectPromptPolicy={{ includeGlobalPrompt: true }}
        selectedProject={projectA}
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        refreshRuntimeTools={vi.fn().mockResolvedValue(undefined)}
        runtimeTools={{ tmux: { available: true, command: "tmux" } }}
        projects={[]}
        setActiveView={vi.fn()}
        settings={settings}
        t={createTranslator("en")}
        updateProjectPrompt={updateProjectPrompt}
        updateProjectPromptPolicy={vi.fn().mockResolvedValue(undefined)}
        updateSettings={vi.fn()}
      />
    );

    const editor = screen.getByRole("textbox", { name: "Project Prompt" });
    expect(editor).toHaveValue("# Project Prompt\n\nVisible policy.");
    await userEvent.clear(editor);
    await userEvent.type(editor, "Updated project policy.");
    await userEvent.click(screen.getByRole("button", { name: "Save Project Prompt" }));

    expect(updateProjectPrompt).toHaveBeenCalledWith("Updated project policy.");
  });

  it("keeps project prompt editable while prompt markdown is loading", async () => {
    stubLayoutApis();
    const updateProjectPrompt = vi.fn().mockResolvedValue(true);

    render(
      <SettingsView
        agentDetectionRefreshing={false}
        agents={[]}
        graph={null}
        language="en"
        projectPromptMarkdown={null}
        projectPromptPolicy={{ includeGlobalPrompt: true }}
        selectedProject={projectA}
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        refreshRuntimeTools={vi.fn().mockResolvedValue(undefined)}
        runtimeTools={{ tmux: { available: true, command: "tmux" } }}
        projects={[projectA]}
        setActiveView={vi.fn()}
        settings={settings}
        t={createTranslator("en")}
        updateProjectPrompt={updateProjectPrompt}
        updateProjectPromptPolicy={vi.fn().mockResolvedValue(undefined)}
        updateSettings={vi.fn()}
      />
    );

    const editor = screen.getByRole("textbox", { name: "Project Prompt" });
    expect(editor).toBeEnabled();
    await userEvent.type(editor, "Policy while graph is unavailable.");
    await userEvent.click(screen.getByRole("button", { name: "Save Project Prompt" }));

    expect(updateProjectPrompt).toHaveBeenCalledWith("Policy while graph is unavailable.");
  });

  it("shows and saves the global prompt independently of project selection", async () => {
    stubLayoutApis();
    const updateGlobalPrompt = vi.fn().mockResolvedValue(true);

    render(
      <SettingsView
        agentDetectionRefreshing={false}
        agents={[]}
        globalPromptMarkdown={"# Global Prompt\n\nShared policy."}
        graph={null}
        language="en"
        projects={[]}
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        refreshRuntimeTools={vi.fn().mockResolvedValue(undefined)}
        runtimeTools={{ tmux: { available: true, command: "tmux" } }}
        setActiveView={vi.fn()}
        settings={settings}
        t={createTranslator("en")}
        updateGlobalPrompt={updateGlobalPrompt}
        updateSettings={vi.fn()}
      />
    );

    const editor = screen.getByRole("textbox", { name: "Global Prompt" });
    expect(editor).toHaveValue("# Global Prompt\n\nShared policy.");
    await userEvent.clear(editor);
    await userEvent.type(editor, "Updated global policy.");
    await userEvent.click(screen.getByRole("button", { name: "Save Global Prompt" }));

    expect(updateGlobalPrompt).toHaveBeenCalledWith("Updated global policy.");
  });

  it("persists the developer mode switch explicitly", async () => {
    stubLayoutApis();
    const updateSettings = vi.fn();

    render(
      <SettingsView
        agentDetectionRefreshing={false}
        agents={[]}
        graph={null}
        language="en"
        projects={[]}
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        refreshRuntimeTools={vi.fn().mockResolvedValue(undefined)}
        runtimeTools={{ tmux: { available: true, command: "tmux" } }}
        setActiveView={vi.fn()}
        settings={settings}
        t={createTranslator("en")}
        updateSettings={updateSettings}
      />
    );

    await userEvent.click(screen.getByRole("switch", { name: "Developer mode" }));

    expect(updateSettings).toHaveBeenCalledWith({ developerMode: true });
  });

  it("disables agent switches when the CLI is not detected", async () => {
    const refreshAgentDetections = vi.fn().mockResolvedValue(undefined);

    render(
      <AgentSettingsPanel
        agentDetectionRefreshing={false}
        agents={[
          {
            runnerKind: "cli",
            kind: "codex",
            name: "Codex",
            command: "codex",
            versionArgs: ["--version"],
            execArgs: ["exec", "-"],
            fullAccessArgs: ["exec", "--sandbox", "danger-full-access", "-"],
            installed: false,
            version: null,
            unavailableReason: "not found"
          }
        ]}
        labels={{
          agentDetected: "CLI detected",
          agentEnableDescription: "Run {command}",
          agentFullAccess: "Full access",
          agentFullAccessDescription: "Run {command}",
          agentInstallStatus: "Local agent installation status",
          agentMissing: "CLI not detected",
          agentMissingCannotEnable: "Install before enabling.",
          agentAcpAdapterHint: "ACP adapter is separate from the CLI.",
          agentInstallCommandLabel: "Install command",
          agentLoginCommandLabel: "Login command",
          agentRefresh: "Refresh",
          agentRefreshing: "Refreshing",
          acpModelManaged: "Model is managed by the agent configuration.",
          acpPermissionsManaged: "Permissions are managed by the agent configuration.",
          acpSessionMode: "Session mode",
          acpNotProbed: "Run executor preflight to discover ACP options.",
          acpProbing: "Testing..."
        }}
        refreshAgentDetections={refreshAgentDetections}
        settings={settings}
        t={createTranslator("en")}
        updateSettings={vi.fn()}
      />
    );

    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(refreshAgentDetections).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("switch", { name: "Codex" })).toBeDisabled();
    expect(screen.queryByText("Full access")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Codex options" }));
    expect(screen.getByRole("switch", { name: "Full access" })).toBeDisabled();
  });

  it("expands ACP agents and reports an unavailable desktop bridge inline", async () => {
    render(
      <AgentSettingsPanel
        agentDetectionRefreshing={false}
        agents={[
          {
            runnerKind: "acp",
            kind: "codex",
            name: "Codex",
            command: "codex-acp",
            versionArgs: ["--version"],
            execArgs: [],
            fullAccessArgs: [],
            installed: true,
            version: "1.0.0",
            unavailableReason: null
          }
        ]}
        labels={{
          agentDetected: "Agent detected",
          agentEnableDescription: "Run {command}",
          agentFullAccess: "Full access",
          agentFullAccessDescription: "Run {command}",
          agentInstallStatus: "Agent installation status",
          agentMissing: "Agent not detected",
          agentMissingCannotEnable: "Install before enabling.",
          agentAcpAdapterHint: "ACP adapter is separate from the CLI.",
          agentInstallCommandLabel: "Install command",
          agentLoginCommandLabel: "Login command",
          agentRefresh: "Refresh",
          agentRefreshing: "Refreshing",
          acpModelManaged: "Model is managed by the agent configuration.",
          acpPermissionsManaged: "Permissions are managed by the agent configuration.",
          acpSessionMode: "Session mode",
          acpNotProbed: "Run executor preflight to discover ACP options.",
          acpProbing: "Testing..."
        }}
        refreshAgentDetections={vi.fn().mockResolvedValue(undefined)}
        settings={{ ...settings, execution: { ...settings.execution, agentTransport: "acp" } }}
        t={createTranslator("en")}
        updateSettings={vi.fn()}
      />
    );

    expect(screen.getByRole("switch", { name: "Codex" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "Codex options" }));
    expect(screen.getByText("Desktop bridge unavailable.")).toBeInTheDocument();
    expect(screen.queryByText("Full access")).not.toBeInTheDocument();
  });
});
