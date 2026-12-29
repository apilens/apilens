// The project settings sections that have content, by slug (#800). Adding a section: write
// `sections/<slug>.tsx` exporting `load` and `render`, then add one line here. Every section listed
// in `lib/project-settings.ts` needs an entry (a test checks it).
import * as apps from "./apps";
import * as capture from "./capture";
import * as environments from "./environments";
import * as general from "./general";
import * as inboundFilters from "./inbound-filters";
import * as privacy from "./privacy";
import * as sdk from "./sdk";
import { type Section, section } from "./types";
import * as stats from "./stats";

export const SECTION_CONTENT: Readonly<Record<string, Section>> = {
  "": section(general),
  apps: section(apps),
  environments: section(environments),
  sdk: section(sdk),
  capture: section(capture),
  "inbound-filters": section(inboundFilters),
  privacy: section(privacy),
  stats: section(stats),
};
