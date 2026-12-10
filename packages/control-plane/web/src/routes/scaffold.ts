import { Badge } from "@vibevarium/ui/components/badge";
import { Button } from "@vibevarium/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@vibevarium/ui/components/card";
import { Input } from "@vibevarium/ui/components/input";
import { Label } from "@vibevarium/ui/components/label";
import { Separator } from "@vibevarium/ui/components/separator";
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon, Loader2Icon, PlusIcon, XIcon } from "@vibevarium/ui/lib/icons";
import { Cause, Effect, Layer, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";
import {
  Apps,
  Directory,
  Provision,
  ProvisionRequirementsQuery,
  ProvisionStatusQuery,
  ProvisioningOptionsQuery,
} from "../data";
import { errorMessage } from "../api";
import { AppRoute, type AppRoute as AppRouteType } from "../routes";

const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_DESCRIPTION_LENGTH = 240;
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const resultMessage = (result: AsyncResult.Failure<unknown, unknown>): string => message(Cause.squash(result.cause));
const resultValue = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | undefined => {
  return AsyncResult.isSuccess(result) ? result.value : undefined;
};

const Feature = Schema.Literals(["r2"]);
type Feature = typeof Feature.Type;

const FEATURE_LABELS: Readonly<Record<Feature, string>> = {
  r2: "R2 bucket",
};

const STEPS = ["Details", "Options", "Review"] as const;
const ScaffoldRoute = AppRoute.subset(["Scaffold"]);

const textareaClasses =
  "min-h-[84px] w-full min-w-0 resize-y rounded-md border border-input bg-transparent px-2.5 py-2 text-sm transition-colors outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:cursor-not-allowed disabled:bg-input/50 disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:bg-input/30 dark:disabled:bg-input/80 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40";

const ScaffoldMessage = UiSchema.TaggedEnum({
  UpdatedName: { name: Schema.String },
  UpdatedDescription: { description: Schema.String },
  ChangedFeature: { feature: Feature, checked: Schema.Boolean },
  WentBack: {},
  WentNext: {},
  SubmittedProvision: {},
  StartedProvision: { jobId: Schema.String, name: Schema.String },
  FailedProvision: { reason: Schema.String },
  RetriedStatus: {},
  FinishedInvalidation: {},
  ResetWizard: {},
});

const Model = Schema.Struct({
  step: Schema.Number,
  name: Schema.String,
  description: Schema.String,
  features: Schema.Array(Feature),
  invalidatedJob: Schema.NullOr(Schema.String),
});
type Model = typeof Model.Type;

const patchJob = (route: Extract<AppRouteType, { readonly _tag: "Scaffold" }>, job: string | undefined) =>
  Router.patchSearch(AppRoute, route, { job }).pipe(Command.asNoop);

const RefreshStatus = Command.make(
  "control-plane/RefreshProvisionStatus",
  { args: { jobId: Schema.String } },
  ({ jobId }) => ProvisionStatusQuery.invalidate({ jobId }).pipe(Effect.as(Component.noop)),
);

const RefreshApps = Command.make("control-plane/RefreshProvisionedApps", {}, () =>
  Effect.all([Apps.invalidate(), Directory.invalidate()], { discard: true }).pipe(
    Effect.as(Component.noop),
  )
);

export const ScaffoldWizardNoDeps = Html.component({
  name: "ScaffoldWizard",
  props: Schema.Struct({ route: ScaffoldRoute }),
  model: Model,
  message: ScaffoldMessage,
  queries: {
    options: {
      query: ProvisioningOptionsQuery,
      args: () => ({}),
    },
    requirements: {
      query: ProvisionRequirementsQuery,
      dropPrevious: true,
      debounce: "200 millis",
      args: ({ model }: { readonly model: Model }) => {
        const name = model.name.trim();
        return dnsLabel.test(name) ? { name } : undefined;
      },
    },
    status: {
      query: ProvisionStatusQuery,
      args: ({ props }: { readonly props: { readonly route: Extract<AppRouteType, { readonly _tag: "Scaffold" }> } }) =>
        props.route.search.job === undefined ? undefined : { jobId: props.route.search.job },
      onChange: (result) =>
        result._tag === "Success" && result.value.status === "succeeded"
          ? ScaffoldMessage.FinishedInvalidation()
          : undefined,
    },
  },
}).make({
  init: () => ({ step: 0, name: "", description: "", features: [], invalidatedJob: null }),
  update: {
    UpdatedName: ($, { name }) => $.evolve({ name }),
    UpdatedDescription: ($, { description }) => $.evolve({ description }),
    ChangedFeature: ($, { feature, checked }) =>
      $.evolve({
        features: (features) => checked
          ? features.includes(feature) ? features : [...features, feature]
          : features.filter((value) => value !== feature),
      }),
    WentBack: ($) => $.evolve({ step: (step) => Math.max(0, step - 1) }),
    WentNext: ($) => $.evolve({ step: (step) => Math.min(STEPS.length - 1, step + 1) }),
    SubmittedProvision: ($) => {
      const name = $.model.name.trim();
      const description = $.model.description.replace(/\s+/g, " ").trim();
      if (
        name === "" ||
        description.length > MAX_DESCRIPTION_LENGTH ||
        $.props.route.search.job !== undefined
      ) {
        return $.model;
      }
      return $.run(Provision.make({
        name,
        ...(description === "" ? {} : { description }),
        ...($.model.features.length === 0 ? {} : { features: $.model.features }),
      }).pipe(Command.match({
        onSuccess: ({ jobId }) => ScaffoldMessage.StartedProvision({ jobId, name }),
        onFailure: (error) => ScaffoldMessage.FailedProvision({ reason: errorMessage(error) }),
      })));
    },
    StartedProvision: ($, { jobId, name }) =>
      $.run(patchJob($.props.route, jobId)).send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: { id: `provision-${jobId}`, title: `Provisioning ${name}`, type: "success" },
      }),
    FailedProvision: ($, { reason }) =>
      $.send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: { id: "provision-failed", title: "Could not provision app", description: reason, type: "error", priority: "high" },
      }),
    RetriedStatus: ($) => {
      const jobId = $.props.route.search.job;
      return jobId === undefined ? $.model : $.run(RefreshStatus.make({ jobId }));
    },
    FinishedInvalidation: ($) => {
      const job = $.props.route.search.job;
      if (job === undefined || $.model.invalidatedJob === job) return $.model;
      return $.evolve({ invalidatedJob: job }).run(RefreshApps.make({}));
    },
    ResetWizard: ($) =>
      $.set({
        step: 0,
        name: "",
        description: "",
        features: [],
        invalidatedJob: null,
      }).run(patchJob($.props.route, undefined)),
  },
  view: (h, model) => {
    const options = h.queries.options;
    const requirements = h.queries.requirements;
    const status = h.queries.status;
    const optionsValue = resultValue(options);
    const requirementsValue = resultValue(requirements);
    const statusValue = resultValue(status);
    const name = model.name.trim();
    const description = model.description.replace(/\s+/g, " ").trim();
    const nameValid = dnsLabel.test(name);
    const descriptionValid = description.length <= MAX_DESCRIPTION_LENGTH;
    const requirementsValid = AsyncResult.isSuccess(requirements) && requirements.value.available && !requirements.waiting;
    const report = optionsValue;

    if (h.props.route.search.job !== undefined) {
      return ProvisioningRun(h, {
        status: statusValue,
        isLoading: status._tag === "Initial",
        error: status._tag === "Failure" ? resultMessage(status) : null,
      });
    }

    if (options._tag === "Initial") {
      return Card(h).children(CardContent(h, { className: "flex items-center gap-2 py-8 text-sm text-muted-foreground" }).children(
        Loader2Icon(h).class("size-4 animate-spin"),
        "Loading provisioning options…",
      ));
    }
    if (report === undefined) {
      return Card(h).children(CardHeader(h).children(
        CardTitle(h).children("Provision a new app"),
        CardDescription(h).children(`Could not load provisioning options: ${options._tag === "Failure" ? resultMessage(options) : "No report returned."}`),
      ));
    }

    const cloudflareCap = report.deployTargets.cloudflare;
    const cloudflareUsable = cloudflareCap.enabled && cloudflareCap.credentialsValid;
    const canNext = model.step === 0 ? nameValid && descriptionValid && requirementsValid : true;

    return Card(h).children(
      CardHeader(h).children(
        CardTitle(h, { className: "flex items-center gap-2" }).children(
          PlusIcon(h).class("size-5 text-muted-foreground"),
          "Provision a new app",
        ),
        CardDescription(h).children(
          "Create a Cloudflare Workers + D1 app with a repository, domain, OIDC client, and tool discovery.",
        ),
      ),
      CardContent(h, { className: "flex flex-col gap-6" }).children(
        Stepper(h, STEPS, model.step),
        Separator(h),
        model.step === 0 && h.div.class("grid gap-5").children(
          h.div.class("grid gap-2").children(
            Label(h).attr("for", h.id("app-name")).children("App name"),
            Input(h, {
              value: model.name,
              onUpdate: (name) => ScaffoldMessage.UpdatedName({ name }),
              attrs: { id: h.id("app-name"), autofocus: "", placeholder: "app-name (lower-kebab)" },
            }),
            h.p.class("text-xs text-muted-foreground").children(
              "DNS-label-safe: lowercase letters, digits, dashes. Becomes ",
              h.code(name !== "" && nameValid ? `${name}.<domain>` : "<name>.<domain>"),
            ),
            name !== "" && !nameValid && h.p.class("text-xs text-destructive").children("Invalid name — lower-kebab-case, 1–63 chars."),
            nameValid && requirements.waiting && h.p.class("flex items-center gap-1.5 text-xs text-muted-foreground").children(
              Loader2Icon(h).class("size-3 animate-spin"),
              "Verifying requirements…",
            ),
            nameValid && requirements._tag === "Failure" && h.p.class("text-xs text-destructive").children(
              `Could not verify requirements: ${resultMessage(requirements)}`,
            ),
            requirementsValue !== undefined && h.ul.class("mt-1 grid gap-1 rounded-md border p-3").children(
              requirementsValue.checks.map((check) => h.li.key(check.id).class(`flex items-center gap-2 text-xs ${check.available ? "text-emerald-600 dark:text-emerald-400" : "text-destructive"}`).children(
                check.available ? CheckIcon(h).class("size-3.5") : XIcon(h).class("size-3.5"),
                h.span.class("font-medium").children(`${check.label}:`),
                ` ${check.detail}`,
              )),
            ),
          ),
          h.div.class("grid gap-2").children(
            h.div.class("flex items-center justify-between gap-2").children(
              Label(h).attr("for", h.id("app-description")).children("Description"),
              h.span.class("text-xs text-muted-foreground").children(
                description.length > 0 ? `${description.length}/${MAX_DESCRIPTION_LENGTH}` : "Optional",
              ),
            ),
            h.textarea
              .class(textareaClasses)
              .attrs({
                id: h.id("app-description"),
                rows: "3",
                maxlength: String(MAX_DESCRIPTION_LENGTH),
                placeholder: "What does this app do?",
                ...(descriptionValid ? {} : { "aria-invalid": "true" }),
              })
              .value(model.description)
              .on("input", ({ value }) => ScaffoldMessage.UpdatedDescription({ description: value })),
            h.p.class("text-xs text-muted-foreground").children(
              "Shown in the app gallery and used as the repository description.",
            ),
            !descriptionValid && h.p.class("text-xs text-destructive").children(
              `Description must be ${MAX_DESCRIPTION_LENGTH} characters or fewer.`,
            ),
          ),
        ),
        model.step === 1 && h.div.class("grid gap-3").children(
          Label(h).children("Additional options"),
          FeatureToggle(h, {
            title: "R2 bucket",
            blurb: "Attach a per-app Cloudflare R2 object-storage bucket.",
            cap: report.features.r2,
            checked: model.features.includes("r2"),
            onChange: (checked) => ScaffoldMessage.ChangedFeature({ feature: "r2", checked }),
          }),
          !report.features.r2.enabled && h.p.class("text-xs text-muted-foreground").children(
            "No optional features are enabled in the platform config. Set VIBEVARIUM_FEATURES=r2 to offer R2 buckets.",
          ),
        ),
        model.step === 2 && h.div.class("grid gap-2 text-sm").children(
          ReviewRow(h, "App name", name),
          ReviewRow(h, "Description", description === "" ? "None" : description),
          ReviewRow(
            h,
            "Additional options",
            model.features.length === 0
              ? "None"
              : model.features.map((feature) => FEATURE_LABELS[feature]).join(", "),
          ),
          !cloudflareUsable && h.div.class("mt-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive").children(
            !cloudflareCap.enabled
              ? "Cloudflare provisioning is not enabled in this environment."
              : `Cloudflare provisioning is missing credentials: ${cloudflareCap.missing.join(", ")}`,
          ),
          h.p.class("mt-2 text-xs text-muted-foreground").children("Submitting starts an async provisioning job — you can watch each step complete."),
        ),
        Separator(h),
        h.div.class("flex items-center justify-between").children(
          Button(h, { variant: "outline", disabled: model.step === 0, onPress: ScaffoldMessage.WentBack() }).children(
            ChevronLeftIcon(h).class("size-4"),
            " Back",
          ),
          model.step < STEPS.length - 1
            ? Button(h, { disabled: !canNext, onPress: ScaffoldMessage.WentNext() }).children("Next ", ChevronRightIcon(h).class("size-4"))
            : Button(h, {
              disabled: !nameValid || !descriptionValid || !requirementsValid || !cloudflareUsable || h.isRunning(Provision),
              onPress: ScaffoldMessage.SubmittedProvision(),
            }).children("Provision app"),
        ),
      ),
    );
  },
});

const Stepper = <M,>(h: Html.H<M>, steps: ReadonlyArray<string>, current: number) =>
  h.ol.class("flex items-center gap-2").children(steps.map((label, index) =>
    h.li.key(label).class("flex items-center gap-2").children(
      h.span.class(`flex size-6 items-center justify-center rounded-full text-xs font-medium ${index < current ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" : index === current ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"}`).children(
        index < current ? CheckIcon(h).class("size-3.5") : String(index + 1),
      ),
      h.span.class(`text-sm ${index === current ? "text-foreground" : "text-muted-foreground"}`).children(label),
      index < steps.length - 1 && h.span.class("mx-1 h-px w-6 bg-border"),
    )
  ));

type Capability = {
  readonly enabled: boolean;
  readonly credentialsValid: boolean;
  readonly missing: ReadonlyArray<string>;
};

const FeatureToggle = <M,>(h: Html.H<M>, options: {
  readonly title: string;
  readonly blurb: string;
  readonly cap: Capability;
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => M;
}) => {
  const usable = options.cap.enabled && options.cap.credentialsValid;
  return h.label.class(`flex items-start gap-3 rounded-lg border p-4 transition-colors ${usable ? "cursor-pointer hover:border-foreground/30" : "cursor-not-allowed opacity-50"} ${options.checked ? "border-primary bg-primary/5" : "border-border"}`).children(
    h.input.attrs({ type: "checkbox" }).class("mt-1 size-4 accent-primary").disabled(!usable).checked(options.checked)
      .on("change", ({ checked }) => options.onChange(checked)),
    h.span.class("flex-1").children(
      h.span.class("flex items-center justify-between gap-2").children(
        h.span.class("font-medium").children(options.title),
        !options.cap.enabled ? Badge(h, { variant: "outline" }).children("not enabled") : !options.cap.credentialsValid ? Badge(h, { variant: "destructive" }).children("missing creds") : null,
      ),
      h.span.class("mt-0.5 block text-xs text-muted-foreground").children(options.blurb),
      !usable && options.cap.missing.length > 0 && h.span.class("mt-1 block text-xs text-destructive").children(`Missing: ${options.cap.missing.join(", ")}`),
    ),
  );
};

const ReviewRow = <M,>(h: Html.H<M>, label: string, value: string) =>
  h.div.class("flex items-start justify-between gap-4").children(
    h.span.class("shrink-0 text-muted-foreground").children(label),
    h.span.class("text-right font-medium break-words").children(value),
  );

const ProvisioningRun = (h: Html.H<typeof ScaffoldMessage.Type>, options: {
  readonly status: typeof ProvisionStatusQuery.success.Type | undefined;
  readonly isLoading: boolean;
  readonly error: string | null;
}) => {
  const failed = options.status?.status === "failed" || options.status?.status === "dead";
  const finished = options.status?.status === "succeeded" || failed;
  return Card(h).children(
    CardHeader(h).children(
      CardTitle(h, { className: "flex items-center gap-2" }).children(
        options.status?.status === "succeeded" ? Badge(h, { variant: "success" }).children("provisioned") : failed ? Badge(h, { variant: "destructive" }).children("failed") : Loader2Icon(h).class("size-4 animate-spin text-muted-foreground"),
        `Provisioning ${options.status?.name ?? "app"}`,
      ),
      CardDescription(h).children(
        options.isLoading || options.status === undefined ? "Starting the job…" : options.status.status === "pending" ? "The job is queued and will start shortly." : options.status.status === "running" ? "The job is running — each step flips as it completes." : failed ? (options.status.error ?? "The provisioning job failed.") : "All steps completed.",
      ),
    ),
    CardContent(h, { className: "flex flex-col gap-4" }).children(
      h.ol.class("grid gap-2").children((options.status?.steps ?? []).map((step) =>
        h.li.key(step.id).class("flex items-center gap-3 text-sm").children(
          h.span.class(`flex size-5 items-center justify-center rounded-full ${step.state === "done" ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" : step.state === "failed" ? "bg-destructive/15 text-destructive" : step.state === "running" ? "bg-primary/15 text-primary" : "bg-muted text-muted-foreground"}`).children(
            step.state === "done" ? CheckIcon(h).class("size-3") : step.state === "failed" ? XIcon(h).class("size-3") : step.state === "running" ? Loader2Icon(h).class("size-3 animate-spin") : h.span.class("size-1.5 rounded-full bg-current"),
          ),
          h.span.class(step.state === "pending" ? "text-muted-foreground" : "").children(step.label),
          step.detail !== undefined && h.span.class("ml-auto truncate text-xs text-muted-foreground").children(step.detail),
        )
      )),
      options.error !== null && h.div.class("flex items-center justify-between gap-3 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive").children(
        h.span(`Could not refresh this job: ${options.error}`),
        Button(h, { variant: "outline", size: "sm", onPress: ScaffoldMessage.RetriedStatus() }).children("Retry"),
      ),
      options.status?.status === "succeeded" && options.status.result !== undefined && h.div.class("rounded-md bg-muted p-3 text-xs").children(
        ReviewRow(h, "URL", typeof options.status.result.url === "string" ? options.status.result.url : ""),
        ReviewRow(h, "Repo", typeof options.status.result.repoUrl === "string" ? options.status.result.repoUrl : ""),
      ),
      finished && h.div.class("flex justify-end").children(
        Button(h, { onPress: ScaffoldMessage.ResetWizard() }).children("Provision another app"),
      ),
    ),
  );
};

export const ScaffoldWizard = ScaffoldWizardNoDeps.pipe(
  Component.provide(Layer.mergeAll(
    ProvisioningOptionsQuery.layer,
    ProvisionRequirementsQuery.layer,
    ProvisionStatusQuery.layer,
    Provision.layer,
  )),
);
