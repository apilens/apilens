// The project settings sections that have content, by slug (#800). Adding a section: write
// `sections/<slug>.tsx` exporting `load` and `render`, then add one line here. A section listed
// in `lib/project-settings.ts` without an entry here shows "Nothing here yet".
import * as alerts from "./alerts";
import * as capture from "./capture";
import * as danger from "./danger";
import * as detectors from "./detectors";
import * as environments from "./environments";
import * as general from "./general";
import * as healthChecks from "./health-checks";
import * as ingest from "./ingest";
import * as integrations from "./integrations";
import * as logPolicy from "./log-policy";
import * as privacy from "./privacy";
import * as releases from "./releases";
import * as retention from "./retention";
import * as sdk from "./sdk";
import { type Section, section } from "./types";
import * as usage from "./usage";

export const SECTION_CONTENT: Readonly<Record<string, Section>> = {
  "": section(general),
  environments: section(environments),
  sdk: section(sdk),
  releases: section(releases),
  capture: section(capture),
  privacy: section(privacy),
  "log-policy": section(logPolicy),
  retention: section(retention),
  ingest: section(ingest),
  usage: section(usage),
  alerts: section(alerts),
  detectors: section(detectors),
  "health-checks": section(healthChecks),
  integrations: section(integrations),
  danger: section(danger),
};
