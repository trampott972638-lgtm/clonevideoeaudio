import type { SVGProps } from "react";
type Props = SVGProps<SVGSVGElement> & { size?: number };
function icon(paths: string[]) {
  return function Icon({ size = 24, ...props }: Props) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        {...props}
      >
        {paths.map((d, i) => (
          <path d={d} key={i} />
        ))}
      </svg>
    );
  };
}
export const Activity = icon(["M3 12h4l3-8 4 16 3-8h4"]);
export const ArrowDownToLine = icon(["M12 3v12m-5-5 5 5 5-5", "M4 17v4h16v-4"]);
export const ArrowRight = icon(["M4 12h16m-6-6 6 6-6 6"]);
export const AudioLines = icon(["M4 9v6m4-9v12m4-15v18m4-15v12m4-9v6"]);
export const Check = icon(["M5 12l4 4L19 6"]);
export const ChevronDown = icon(["m6 9 6 6 6-6"]);
export const ChevronRight = icon(["m9 6 6 6-6 6"]);
export const Headphones = icon([
  "M3 14v-3a9 9 0 0 1 18 0v3",
  "M3 13h4v8H3zM17 13h4v8h-4z",
]);
export const LayoutDashboard = icon([
  "M3 3h7v8H3zM14 3h7v5h-7zM3 15h7v6H3zM14 12h7v9h-7z",
]);
export const LoaderCircle = icon(["M21 12a9 9 0 1 1-9-9"]);
export const LockKeyhole = icon([
  "M5 10h14v11H5z",
  "M8 10V6a4 4 0 0 1 8 0v4",
  "M12 14v3",
]);
export const LogOut = icon(["M9 4H4v16h5", "M10 12h11m-4-4 4 4-4 4"]);
export const Menu = icon(["M4 6h16M4 12h16M4 18h16"]);
export const Mic = icon([
  "M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0z",
  "M5 11v1a7 7 0 0 0 14 0v-1M12 19v3m-4 0h8",
]);
export const Pause = icon(["M8 5v14M16 5v14"]);
export const Play = icon(["m7 4 14 8-14 8z"]);
export const Plus = icon(["M12 5v14M5 12h14"]);
export const RefreshCw = icon([
  "M20 8a8 8 0 0 0-14-3L3 8m0-5v5h5",
  "M4 16a8 8 0 0 0 14 3l3-3m0 5v-5h-5",
]);
export const Search = icon([
  "M16 10a6 6 0 1 1-12 0 6 6 0 0 1 12 0",
  "m15 15 6 6",
]);
export const ShieldCheck = icon([
  "m12 2 8 4v6c0 5-8 10-8 10S4 17 4 12V6z",
  "m8 12 3 3 5-6",
]);
export const Sparkles = icon([
  "m12 3 2.6 6.4L21 12l-6.4 2.6L12 21l-2.6-6.4L3 12l6.4-2.6z",
  "M21 2v4m-2-2h4",
]);
export const Square = icon(["M5 5h14v14H5z"]);
export const Trash2 = icon([
  "M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7",
]);
export const Upload = icon(["M12 16V3m-5 5 5-5 5 5", "M4 16v5h16v-5"]);
export const Waves = icon([
  "M2 6c4-5 6 5 10 0s6 5 10 0M2 12c4-5 6 5 10 0s6 5 10 0M2 18c4-5 6 5 10 0s6 5 10 0",
]);
export const X = icon(["m6 6 12 12M6 18 18 6"]);
