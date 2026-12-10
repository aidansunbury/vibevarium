import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { Command, Router } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { ToastProvider } from "effect/ui/kit";
import { Locator } from "effect/ui/testing";
import type { ProvisioningOptions } from "../api";
import { Provision } from "../data";
import { AppRoute } from "../routes";
import { ScaffoldWizardNoDeps } from "./scaffold";

const fullOptions: ProvisioningOptions = {
  defaultTarget: "cloudflare",
  defaultDatabase: "cf-d1",
  authProvider: "casdoor",
  deployTargets: {
    cloudflare: { enabled: true, credentialsValid: true, missing: [] },
  },
  database: {
    "cf-d1": { enabled: true, credentialsValid: true, missing: [] },
  },
  features: {
    r2: { enabled: true, credentialsValid: true, missing: [] },
  },
  authProviders: {
    casdoor: { enabled: true, credentialsValid: true, missing: [] },
    workos: { enabled: false, credentialsValid: false, missing: ["WORKOS_CLIENT_ID"] },
  },
};

const availableRequirements = (name: string) => ({
  available: true,
  checks: [
    { id: "registry" as const, label: "App name", available: true, detail: `App “${name}” is available` },
    { id: "repository" as const, label: "Repository", available: true, detail: `Repository name “${name}” is available` },
    { id: "domain" as const, label: "Domain", available: true, detail: `Domain is available: ${name}.vibevarium.com` },
  ],
});

const issuedProvision = (args: Parameters<typeof Provision.make>[0]) =>
  Provision.make(args).pipe(
    Command.match({
      onSuccess: () => ({ _tag: "noop" }),
      onFailure: () => ({ _tag: "noop" }),
    }),
  );

describe("ScaffoldWizard (3-step flow)", () => {
  it.effect("walks through Details -> Options -> Review and submits name, description, and R2 without AWS/Hyperdrive", () =>
    Effect.gen(function*() {
      const route = AppRoute.Scaffold({ params: {}, search: {} });
      const scene = yield* HtmlScene.make(ScaffoldWizardNoDeps, { route });

      scene
        .loaded("options", fullOptions)
        // Step 1: Details (Name + Description)
        .expect(Locator.text("Details")).toExist()
        .expect(Locator.text("Options")).toExist()
        .expect(Locator.text("Review")).toExist()
        .expect(Locator.text("Target")).toBeAbsent()
        .expect(Locator.text("Storage")).toBeAbsent()
        .expect(Locator.text("AWS")).toBeAbsent()
        .expect(Locator.text("Hyperdrive")).toBeAbsent()
        .type(HtmlLocator.label("App name"), "expenses")
        .loaded("requirements", availableRequirements("expenses"))
        .type(HtmlLocator.label("Description"), "Track team expenses and receipts")
        .click(HtmlLocator.role("button", { name: "Next" }))
        // Step 2: Additional options (R2 only)
        .expect(Locator.text("Additional options")).toExist()
        .expect(Locator.text("R2 bucket")).toExist()
        .expect(Locator.text("Hyperdrive")).toBeAbsent()
        .click(HtmlLocator.role("checkbox"))
        .click(HtmlLocator.role("button", { name: "Next" }))
        // Step 3: Review + Confirm
        .expect(Locator.text("expenses")).toExist()
        .expect(Locator.text("Track team expenses and receipts")).toExist()
        .expect(Locator.text("R2 bucket")).toExist()
        .expect(Locator.text("Target")).toBeAbsent()
        .expect(Locator.text("Database")).toBeAbsent()
        .click(HtmlLocator.role("button", { name: "Provision app" }))
        .expectExact(issuedProvision({
          name: "expenses",
          description: "Track team expenses and receipts",
          features: ["r2"],
        }))
        .resolve(Provision, { jobId: "job-123" })
        .sent(ToastProvider, {
          _tag: "RequestedAdd",
          toast: { id: "provision-job-123", title: "Provisioning expenses", type: "success" },
        })
        .resolve(Router.patchSearch(AppRoute, route, { job: "job-123" }).pipe(Command.asNoop), "navigated");
    }));

  it.effect("omits description and features when left empty", () =>
    Effect.gen(function*() {
      const route = AppRoute.Scaffold({ params: {}, search: {} });
      const scene = yield* HtmlScene.make(ScaffoldWizardNoDeps, { route });

      scene
        .loaded("options", fullOptions)
        .type(HtmlLocator.label("App name"), "handbook")
        .loaded("requirements", availableRequirements("handbook"))
        .click(HtmlLocator.role("button", { name: "Next" }))
        .click(HtmlLocator.role("button", { name: "Next" }))
        .click(HtmlLocator.role("button", { name: "Provision app" }))
        .expectExact(issuedProvision({ name: "handbook" }))
        .resolve(Provision, { jobId: "job-456" })
        .sent(ToastProvider, {
          _tag: "RequestedAdd",
          toast: { id: "provision-job-456", title: "Provisioning handbook", type: "success" },
        })
        .resolve(Router.patchSearch(AppRoute, route, { job: "job-456" }).pipe(Command.asNoop), "navigated");
    }));

  it.effect("disables submit on review when Cloudflare provisioning is unavailable", () =>
    Effect.gen(function*() {
      const unavailableOptions: ProvisioningOptions = {
        ...fullOptions,
        deployTargets: {
          cloudflare: { enabled: false, credentialsValid: false, missing: ["CLOUDFLARE_API_TOKEN"] },
        },
        features: {
          r2: { enabled: false, credentialsValid: false, missing: ["CLOUDFLARE_API_TOKEN"] },
        },
      };

      const scene = yield* HtmlScene.make(ScaffoldWizardNoDeps, {
        route: AppRoute.Scaffold({ params: {}, search: {} }),
      });

      scene
        .loaded("options", unavailableOptions)
        .type(HtmlLocator.label("App name"), "handbook")
        .loaded("requirements", availableRequirements("handbook"))
        .click(HtmlLocator.role("button", { name: "Next" }))
        .click(HtmlLocator.role("button", { name: "Next" }))
        .expect(Locator.text("Cloudflare provisioning is not enabled in this environment.")).toExist()
        .expect(HtmlLocator.role("button", { name: "Provision app" })).toBeDisabled();
    }));
});
