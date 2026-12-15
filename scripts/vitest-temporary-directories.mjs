import { createTemporaryTestEnvironment } from "./test-temporary-directories.mjs";

export default function setup(project) {
  const directory = createTemporaryTestEnvironment("pw-vt-");
  project.config.env = { ...project.config.env, ...directory.env };
  return directory.cleanup;
}
