import { Effect, Schema } from "effect";
import { Command, Component, Head, Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Menu, ToastProvider, Toaster, ToasterRelay } from "effect/ui/kit";
import { Button } from "@vibevarium/ui/components/button";
import { Shell, ShellBody, ShellHeader, ShellHeaderActions, ShellHeaderTitle } from "@vibevarium/ui/layout/shell";
import { LogoLockup } from "@vibevarium/ui/components/logo";
import { Badge } from "@vibevarium/ui/components/badge";
import {
  type Icon,
  LayoutGridIcon,
  LinkIcon,
  MoonIcon,
  PlugIcon,
  PlusIcon,
  ShieldIcon,
  SunIcon,
  TerminalIcon,
  XIcon,
} from "@vibevarium/ui/lib/icons";
import { CliInstallDialog, McpConnectDialog } from "../components/setup-dialogs";
import { logout } from "../api";
import { AppRoute, Session } from "../routes";
import { GalleryPage } from "./index";
import { AppDetailPage } from "./apps.$name";
import { ScaffoldWizard } from "./scaffold";
import { ConnectionsPage } from "./connections";
import { ProfilePage } from "./profile";
import { AdminPage } from "./admin";

const RootMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  ToggledTheme: {},
  OpenedSetup: { dialog: Schema.Literals(["cli", "mcp"]) },
  ClosedSetup: {},
  RequestedAccountMenu: { open: Schema.Boolean },
  PickedAccountAction: { value: Schema.String },
  StartedLogout: {},
});

const theme = (): "light" | "dark" =>
  typeof document !== "undefined" && document.documentElement.classList.contains("dark") ? "dark" : "light";

const Logout = Command.make("control-plane/Logout", {}, () =>
  Effect.tryPromise({ try: logout, catch: () => undefined }).pipe(Effect.orDie));

const AppNavigation = Router.navigable(AppRoute);

const routeTitle = (route: AppRoute): string =>
  AppRoute.match(route, {
    Apps: () => "Apps",
    App: ({ params }) => `${params.name} · vibevarium`,
    Scaffold: () => "Provision · vibevarium",
    Connections: () => "Connections · vibevarium",
    Profile: () => "Profile · vibevarium",
    Admin: () => "Admin · vibevarium",
    NotFound: () => "Not found · vibevarium",
  });

const linkClass = (active: boolean): string =>
  `flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm transition-colors hover:bg-muted hover:text-foreground ${
    active ? "bg-muted text-foreground" : "text-muted-foreground"
  }`;

const navLink = <M,>(h: Html.H<M>, href: string, label: string, navIcon: Icon, active: boolean) =>
  h.a
    .attr("href", href)
    .class(linkClass(active))
    .attr("aria-current", active ? "page" : undefined)
    .children(navIcon(h).class("size-4"), label);

const RootLayoutBase = Html.component({
  name: "ControlPlaneRoot",
  props: Schema.Struct({ route: AppRoute, session: Session }),
  model: Schema.Struct({
    route: AppRoute,
    theme: Schema.Literals(["light", "dark"]),
    setup: Schema.NullOr(Schema.Literals(["cli", "mcp"])),
    accountMenuOpen: Schema.Boolean,
  }),
  message: RootMessage,
  restore: false,
}).make({
  init: ($) => ({ route: $.props.route, theme: theme(), setup: null, accountMenuOpen: false }),
  update: {
    ChangedRoute: ($, { route }) => $.evolve({ route, accountMenuOpen: false }),
    ToggledTheme: ($) => {
      const next = $.model.theme === "dark" ? "light" : "dark";
      document.documentElement.classList.toggle("dark", next === "dark");
      try {
        localStorage.setItem("vibevarium-theme", next);
      } catch {}
      return $.evolve({ theme: next });
    },
    OpenedSetup: ($, { dialog }) => $.evolve({ setup: dialog, accountMenuOpen: false }),
    ClosedSetup: ($) => $.evolve({ setup: null }),
    RequestedAccountMenu: ($, { open }) => $.evolve({ accountMenuOpen: open }),
    PickedAccountAction: ($, { value }) => {
      const closed = $.evolve({ accountMenuOpen: false });
      if (value === "cli" || value === "mcp") return closed.evolve({ setup: value });
      if (value === "logout") return closed.run(Logout.make({}).pipe(Command.asNoop));
      return closed.run(AppNavigation.Profile.push().pipe(Command.asNoop));
    },
    StartedLogout: ($) => $.run(Logout.make({}).pipe(Command.asNoop)),
  },
  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) => RootMessage.ChangedRoute({ route })),
  ],
  head: ({ model }) => [Head.title(routeTitle(model.route))],
  view: (h, model) =>
    ToastProvider(h, {
      props: { limit: 4 },
      view: (toastProvider) => {
        const actor = h.props.session.actor;
        const route = model.route;
        const page = AppRoute.match(route, {
          Apps: () => GalleryPage(h, {}),
          App: (route) => AppDetailPage(h, { props: { route } }),
          Scaffold: (route) => ScaffoldWizard(h, { props: { route } }),
          Connections: () => ConnectionsPage(h, { props: { session: h.props.session } }),
          Profile: () => ProfilePage(h, { props: { session: h.props.session } }),
          Admin: () => AdminPage(h, { props: { session: h.props.session } }),
          NotFound: ({ params }) =>
            h.section.class("flex flex-col gap-3").children(
              h.h1.class("text-lg font-medium").children("Page not found"),
              h.p.class("text-sm text-muted-foreground").children(`No control-plane route matches /${params["*"]}.`),
              h.a.attr("href", AppRoute.Apps.href()).class("text-sm underline").children("Back to apps"),
            ),
        });
        const accountMenu = actor === null ? null : Menu(h, {
          props: {
            open: model.accountMenuOpen,
            items: [
              { value: "profile", label: "Profile & connections" },
              { value: "cli", label: "Install CLI" },
              { value: "mcp", label: "Connect MCP" },
              { value: "logout", label: "Log out" },
            ],
          },
          onEmit: {
            RequestedOpen: () => RootMessage.RequestedAccountMenu({ open: true }),
            RequestedClose: () => RootMessage.RequestedAccountMenu({ open: false }),
            Picked: ({ value }) => RootMessage.PickedAccountAction({ value }),
            Highlighted: () => undefined,
            RequestedQuery: () => undefined,
            Settled: () => undefined,
          },
          view: (menu) =>
            h.div.class("relative").children(
              menu.trigger({
                element: h.button.class("flex items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors hover:bg-muted"),
              }).children(
                h.span.class("flex size-6 items-center justify-center rounded-full bg-primary text-xs font-medium text-primary-foreground")
                  .children((actor.name ?? actor.sub).slice(0, 1).toUpperCase()),
                h.span.class("hidden sm:inline").children(actor.name ?? actor.sub),
              ),
              menu.positioner(h.div.class("z-50 m-0 min-w-56 overflow-visible border-0 bg-transparent p-0")).children(
                menu.popup(h.div.class("min-w-56 rounded-md border bg-popover p-1 text-popover-foreground shadow-md")).children(
                  h.div.class("flex flex-col px-2 py-1.5").children(
                    h.span.class("text-sm text-foreground").children(actor.name ?? actor.sub),
                    h.span.class("text-xs text-muted-foreground").children(actor.sub),
                  ),
                  menu.separator(h.div.class("my-1 h-px bg-border")),
                  menu.item({ element: h.div.class("cursor-default rounded-sm px-2 py-1.5 text-sm data-highlighted:bg-muted"), value: "profile" })
                    .children("Profile & connections"),
                  menu.separator(h.div.class("my-1 h-px bg-border")),
                  menu.item({ element: h.div.class("flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm data-highlighted:bg-muted"), value: "cli" })
                    .children(TerminalIcon(h).class("size-4"), "Install CLI"),
                  menu.item({ element: h.div.class("flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm data-highlighted:bg-muted"), value: "mcp" })
                    .children(PlugIcon(h).class("size-4"), "Connect MCP"),
                  menu.separator(h.div.class("my-1 h-px bg-border")),
                  menu.item({ element: h.div.class("cursor-default rounded-sm px-2 py-1.5 text-sm data-highlighted:bg-muted"), value: "logout" })
                    .children("Log out"),
                ),
              ),
            ),
        });
        return Shell(h).children(
          ShellHeader(h).children(
            ShellHeaderTitle(h).children(
              h.a.attr("href", AppRoute.Apps.href()).class("flex items-center").children(LogoLockup(h)),
            ),
            h.nav.class("hidden items-center gap-1 sm:flex").attr("aria-label", "Main").children(
              navLink(h, AppRoute.Apps.href(), "Apps", LayoutGridIcon, route._tag === "Apps" || route._tag === "App"),
              navLink(h, AppRoute.Scaffold.href(), "Provision", PlusIcon, route._tag === "Scaffold"),
              navLink(h, AppRoute.Connections.href(), "Connections", LinkIcon, route._tag === "Connections"),
              h.props.session.isSuperadmin && navLink(h, AppRoute.Admin.href(), "Admin", ShieldIcon, route._tag === "Admin"),
            ),
            ShellHeaderActions(h).children(
              Button(h, {
                type: "button", variant: "ghost", size: "icon-sm",
                onPress: RootMessage.ToggledTheme(),
              }).attrs({
                "aria-label": model.theme === "dark" ? "Switch to light mode" : "Switch to dark mode",
                title: model.theme === "dark" ? "Switch to light mode" : "Switch to dark mode",
              }).children(model.theme === "dark" ? SunIcon(h).class("size-4") : MoonIcon(h).class("size-4")),
              !h.props.session.authOn && h.div.class("flex items-center gap-2").children(
                Button(h, {
                  type: "button", variant: "ghost", size: "sm",
                  onPress: RootMessage.OpenedSetup({ dialog: "cli" }),
                }).children(TerminalIcon(h).attr("data-icon", "inline-start"), "Install CLI"),
                Button(h, {
                  type: "button", variant: "ghost", size: "sm",
                  onPress: RootMessage.OpenedSetup({ dialog: "mcp" }),
                }).children(PlugIcon(h).attr("data-icon", "inline-start"), "Connect MCP"),
                Badge(h, { variant: "secondary" }).children("auth off"),
              ),
              accountMenu,
            ),
          ),
          ShellBody(h, { children: [page] }),
          CliInstallDialog(h, {
            props: { open: model.setup === "cli" },
            onEmit: { RequestedClose: () => RootMessage.ClosedSetup() },
          }),
          McpConnectDialog(h, {
            props: { open: model.setup === "mcp" },
            onEmit: { RequestedClose: () => RootMessage.ClosedSetup() },
          }),
          ToasterRelay(h, {}),
          toastProvider.viewport(
            h.div
              .class(
                "fixed top-auto right-4 bottom-4 left-auto z-[100] m-0 flex max-h-screen w-80 max-w-[calc(100vw-2rem)] flex-col gap-2 overflow-visible border-0 bg-transparent p-0 text-popover-foreground outline-none",
              )
              .style({ inset: "auto 1rem 1rem auto" }),
          ).children(
            toastProvider.toasts.map((toast) =>
              toastProvider.root({ element: h.div.class("rounded-md border bg-popover p-3 text-sm text-popover-foreground shadow-lg"), toast }).children(
                h.div.class("flex items-start justify-between gap-3").children(
                  h.div.children(
                    toastProvider.title({ element: h.strong.class("font-medium"), toast }).children(toast.title),
                    toast.description !== undefined &&
                      toastProvider.description({ element: h.p.class("mt-1 text-muted-foreground"), toast })
                        .children(toast.description),
                  ),
                  toastProvider.close({ element: h.button.class("inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground").attr("aria-label", "Dismiss"), toast })
                    .children(XIcon(h).class("size-3.5")),
                ),
              )
            ),
          ),
        );
      },
    }),
});

export const RootLayout = RootLayoutBase.pipe(Component.provide(Toaster.layer));
