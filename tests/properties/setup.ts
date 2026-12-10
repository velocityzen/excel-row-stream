import * as hegel from "@hegeldev/hegel";

// Hegel picks its settings profile from the environment: `development`
// locally (100 cases, random seed, failures saved in .hegel/) and `ci` on a CI
// server (100 cases, derandomized, no example database).
//
// PROPERTY_TESTS=nightly asks for a deeper, randomized search. Hegel's own
// HEGEL_DEFAULT_PROFILE can't name a profile registered here, because
// registering one already resolves that variable.
//
// PROPERTY_TESTS=fuzz searches ten times as deep again, for a long run by
// hand after a change to the parser.
const PROFILES: Record<string, number> = { nightly: 2000, fuzz: 20_000 };
const profile = process.env.PROPERTY_TESTS ?? "";
const testCases = PROFILES[profile];
if (testCases !== undefined) {
  hegel.registerProfile(profile, { testCases, derandomize: false });
  hegel.setDefaultProfile(profile);
}
