import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Dialog, ToastProvider } from "effect/ui/kit";
import { Effect, Schema } from "effect";
import { Button } from "@vibevarium/ui/components/button";
import { CheckIcon, CopyIcon, type Icon, PlugIcon, TerminalIcon, XIcon } from "@vibevarium/ui/lib/icons";
import { API_ORIGIN } from "../api";

export const CLI_INSTALL_CMD = "curl -fsSL https://github.com/aidansunbury/vibevarium/releases/latest/download/install.sh | sh";
const CLI_LOGIN_CMD = "vibevarium login\nvibevarium whoami";

export const getMcpUrl = (): string => {
  const origin = (API_ORIGIN || globalThis.location?.origin || "https://api.vibevarium.com").replace(/\/+$/, "");
  return `${origin}/mcp`;
};

const CopyMessage = UiSchema.TaggedEnum({
  ClickedCopy: {},
  Copied: {},
  FailedCopy: {},
  ResetCopied: {},
});

const CopyText = Command.make(
  "control-plane/CopySetupSnippet",
  { args: { code: Schema.String } },
  ({ code }) =>
    Effect.tryPromise(() => navigator.clipboard.writeText(code)).pipe(
      Effect.match({
        onSuccess: () => CopyMessage.Copied(),
        onFailure: () => CopyMessage.FailedCopy(),
      }),
    ),
);

const ResetCopied = Command.make("control-plane/ResetCopiedSetupSnippet", {}, () =>
  Effect.sleep("1500 millis").pipe(Effect.as(CopyMessage.ResetCopied())));

export const CopyBlock = Html.component({
  name: "SetupCopyBlock",
  props: Schema.Struct({ code: Schema.String, label: Schema.optional(Schema.String) }),
  model: Schema.Struct({ copied: Schema.Boolean }),
  message: CopyMessage,
}).make({
  init: () => ({ copied: false }),
  update: {
    ClickedCopy: ($) => $.run(CopyText.make({ code: $.props.code })),
    Copied: ($) =>
      $.evolve({ copied: true })
        .send(ToastProvider, {
          _tag: "RequestedAdd",
          toast: { id: `copy-${$.props.code}`, title: "Copied to clipboard", type: "success" },
        })
        .run(ResetCopied.make({})),
    FailedCopy: ($) =>
      $.send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: {
          id: `copy-${$.props.code}`,
          title: "Could not copy to clipboard",
          type: "error",
          priority: "high",
        },
      }),
    ResetCopied: ($) => $.evolve({ copied: false }),
  },
  view: (h, model) =>
    h.div.class("flex flex-col gap-1.5").children(
      h.props.label !== undefined && h.span.class("text-xs font-medium text-muted-foreground").children(h.props.label),
      h.div.class("relative rounded-md border bg-muted/50 p-3 pr-10 font-mono text-xs leading-relaxed").children(
        h.pre.class("overflow-x-auto whitespace-pre-wrap break-all").children(h.props.code),
        Button(h, {
          type: "button",
          variant: "ghost",
          size: "icon-xs",
          className: "absolute top-2 right-2",
          onPress: CopyMessage.ClickedCopy(),
        }).attr("aria-label", "Copy snippet").children(
          model.copied ? CheckIcon(h).class("size-3.5") : CopyIcon(h).class("size-3.5"),
        ),
      ),
    ),
});

export const SetupDialogEvents = UiSchema.TaggedEnum({ RequestedClose: {} });
const SetupDialogMessage = UiSchema.TaggedEnum({ RequestedClose: {} });

const dialogEvents = {
  RequestedOpen: () => undefined,
  RequestedClose: () => SetupDialogMessage.RequestedClose(),
  Settled: () => undefined,
};

const setupDialog = (
  name: string,
  title: string,
  titleIcon: Icon,
  description: string,
  blocks: ReadonlyArray<{ readonly label: string; readonly code: string }>,
  footnote: string,
) =>
  Html.component({
    name,
    props: Schema.Struct({ open: Schema.Boolean }),
    model: Schema.Null,
    message: SetupDialogMessage,
    events: SetupDialogEvents,
  }).make({
    init: () => null,
    update: { RequestedClose: ($) => $.emit(SetupDialogEvents.RequestedClose()) },
    view: (h) =>
      Dialog(h, {
        props: { open: h.props.open },
        onEmit: dialogEvents,
        view: (dialog) =>
          h.div.class("contents").children(dialog.portal(h.div)?.children(
            dialog.backdrop(h.div.class("fixed inset-0 z-50 bg-black/50")),
            dialog.viewport(h.div.class("fixed inset-0 z-50 grid place-items-center overflow-y-auto p-4")).children(
              dialog.popup(
                h.div.class(
                  "relative grid w-full max-w-lg gap-4 rounded-lg border bg-popover p-6 text-popover-foreground shadow-lg",
                ),
              ).children(
                dialog.close(h.button.class("absolute top-4 right-4 inline-flex size-7 items-center justify-center rounded-md text-muted-foreground opacity-70 transition-colors hover:bg-muted hover:text-foreground hover:opacity-100"))
                  .attr("aria-label", "Close").children(XIcon(h).class("size-4")),
                h.div.class("flex flex-col gap-1.5 text-center sm:text-left").children(
                  dialog.title(h.h2.class("flex items-center gap-2 text-lg leading-none font-semibold")).children(
                    titleIcon(h).class("size-4 text-muted-foreground"),
                    title,
                  ),
                  dialog.description(h.p.class("text-sm text-muted-foreground")).children(description),
                ),
                h.div.class("flex flex-col gap-4").children(
                  blocks.map((block) => CopyBlock(h, { key: block.label, props: block })),
                  h.p.class("text-xs text-muted-foreground").children(footnote),
                ),
              ),
            ),
          )),
      }),
  });

export const CliInstallDialog = setupDialog(
  "CliInstallDialog",
  "Install the CLI",
  TerminalIcon,
  "Download and install the vibevarium binary for macOS or Linux, then sign in with your platform account.",
  [
    { label: "1. Download and install", code: CLI_INSTALL_CMD },
    { label: "2. Sign in and verify", code: CLI_LOGIN_CMD },
  ],
  "Supports macOS (arm64, x64) and Linux (x64). If the repository is private, install the gh CLI and run gh auth login first.",
);

export const McpConnectDialog = setupDialog(
  "McpConnectDialog",
  "Connect to MCP",
  PlugIcon,
  "Connect your AI client to the platform meta-MCP gateway to access every app's tools through one endpoint.",
  [
    { label: "MCP endpoint URL", code: getMcpUrl() },
    { label: "Claude Code", code: `claude mcp add --transport http vibevarium ${getMcpUrl()}` },
    {
      label: "Cursor / MCP JSON config",
      code: JSON.stringify({ mcpServers: { vibevarium: { url: getMcpUrl() } } }, null, 2),
    },
  ],
  "Authentication uses OAuth automatically — your MCP client will prompt you to sign in through your browser on first connect.",
);
