import { defineRailway, github, project, service, volume } from "railway/iac";
// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
export const partial = "NineBelow";
export default defineRailway(() => {
  // Independent of Postgres: never roll this volume back with a database restore.
  const journal = volume("ninebelow-privacy-journal", { region: "sfo", sizeMB: 1024 });
  const NineBelow = service("NineBelow", {
    source: github("jpotter-25/golf9", { branch: "main", checkSuites: true }),
    build: { buildCommand: "npm run build", buildEnvironment: "V3", builder: "RAILPACK" },
    start: "npm --prefix server start",
    healthcheck: "/health",
    healthcheckTimeout: 300,
    deploy: {
      overlapSeconds: 0,
      drainingSeconds: 2,
      restartPolicyType: "ON_FAILURE",
      restartPolicyMaxRetries: 10,
    },
    replicas: { "sfo": 1 },
    volumeMounts: { "/ninebelow-journal": journal },
    domains: ["ninebelow.potterwell.com"],
    networking: { privateNetworkEndpoint: "golf9" },
  });

  return project("airy-freedom", {
    variables: { managed: false },
    resources: [NineBelow, journal],
  });
});
