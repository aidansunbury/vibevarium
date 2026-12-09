import type { Html } from "effect/ui/html";

export type Icon = <M>(h: Html.H<M>) => Html.SvgElement<M, never, SVGSVGElement, "svg">;

/** Create a 24×24 outline SVG icon from Lucide-compatible path data. */
export const icon = (paths: string): Icon =>
<M>(h: Html.H<M>) =>
  h.svg.attrs({
    xmlns: "http://www.w3.org/2000/svg",
    viewBox: "0 0 24 24",
    width: "24",
    height: "24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "2",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  }).children(h.path.attr("d", paths));

export const ArrowUpRightIcon = icon("M7 7h10v10 M7 17 17 7");
export const CheckIcon = icon("m5 12 4 4L19 6");
export const ChevronDownIcon = icon("m6 9 6 6 6-6");
export const ChevronLeftIcon = icon("m15 18-6-6 6-6");
export const ChevronRightIcon = icon("m9 18 6-6-6-6");
export const ChevronUpIcon = icon("m18 15-6-6-6 6");
export const CircleCheckIcon = icon("M22 11.08V12a10 10 0 1 1-5.93-9.14 M9 11l3 3L22 4");
export const CopyIcon = icon("M8 8h12v12H8z M16 8V4H4v12h4");
export const ExternalLinkIcon = icon("M15 3h6v6 M10 14 21 3 M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6");
export const GitBranchIcon = icon("M6 3v12 M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z M18 9a9 9 0 0 1-9 9");
export const GitPullRequestIcon = icon("M18 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z M13 6h3a2 2 0 0 1 2 2v7 M6 9v12");
export const GlobeIcon = icon("M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z M2 12h20 M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10Z");
export const HistoryIcon = icon("M3 12a9 9 0 1 0 3-6.7L3 8 M3 3v5h5 M12 7v5l3 3");
export const InfoIcon = icon("M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z M12 16v-4 M12 8h.01");
export const KeyRoundIcon = icon("m21 2-9.6 9.6 M15.5 7.5l3 3L22 7l-3-3 M11.4 11.5a5.5 5.5 0 1 1-7.8 7.8 5.5 5.5 0 0 1 7.8-7.8Z");
export const LayoutGridIcon = icon("M3 3h7v7H3z M14 3h7v7h-7z M14 14h7v7h-7z M3 14h7v7H3z");
export const LinkIcon = icon("M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71 M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71");
export const LoaderIcon = icon("M12 2v4 M12 18v4 M4.93 4.93l2.83 2.83 M16.24 16.24l2.83 2.83 M2 12h4 M18 12h4 M4.93 19.07l2.83-2.83 M16.24 7.76l2.83-2.83");
export const Loader2Icon = LoaderIcon;
export const LockIcon = icon("M7 11V7a5 5 0 0 1 10 0v4 M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z");
export const MoonIcon = icon("M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z");
export const OctagonXIcon = icon("m15 9-6 6 M9 9l6 6 M7.86 2h8.28L22 7.86v8.28L16.14 22H7.86L2 16.14V7.86Z");
export const PlugIcon = icon("M12 22v-5 M9 8V2 M15 8V2 M18 8v5a6 6 0 0 1-6 6a6 6 0 0 1-6-6V8Z");
export const PlusIcon = icon("M12 5v14 M5 12h14");
export const RadarIcon = icon("M19.07 4.93A10 10 0 0 0 6.99 3.34 M4 6h.01 M2.29 9.62a10 10 0 1 0 17.76-4.72 M16.24 7.76a6 6 0 1 0-8.01 8.91 M12 18h.01 M17.99 11.66a6 6 0 0 1-2.22 5.01 M12 12h.01");
export const RefreshCwIcon = icon("M3 12a9 9 0 0 1 15-6.7L21 8 M21 3v5h-5 M21 12a9 9 0 0 1-15 6.7L3 16 M3 21v-5h5");
export const ScrollTextIcon = icon("M15 12h-5 M15 8h-5 M19 17V5a2 2 0 0 0-2-2H4 M8 21h12a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1H11a1 1 0 0 0-1 1v1a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v2a1 1 0 0 0 1 1h3");
export const SearchIcon = icon("M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z M21 21l-4.35-4.35");
export const ShieldIcon = icon("M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1 1 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1Z");
export const SunIcon = icon("M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z M12 2v2 M12 20v2 M4.93 4.93l1.42 1.42 M17.66 17.66l1.41 1.41 M2 12h2 M20 12h2 M6.34 17.66l-1.41 1.41 M19.07 4.93l-1.41 1.41");
export const TerminalIcon = icon("m4 17 6-6-6-6 M12 19h8");
export const Trash2Icon = icon("M3 6h18 M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6 M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2 M10 11v6 M14 11v6");
export const TriangleAlertIcon = icon("m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z M12 9v4 M12 17h.01");
export const UserPlusIcon = icon("M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z M19 8v6 M22 11h-6");
export const UsersIcon = icon("M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z M22 21v-2a4 4 0 0 0-3-3.87 M16 3.13a4 4 0 0 1 0 7.75");
export const WrenchIcon = icon("M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z");
export const XIcon = icon("M18 6 6 18 M6 6l12 12");
export const ZapIcon = icon("M13 2 3 14h9l-1 8 10-12h-9Z");
