// @ts-check
import node from "@prisma/composer/node";
import { compute } from "@prisma/composer-prisma-cloud";
import { s3 } from "@prisma/composer-prisma-cloud/storage";

export default compute({
  name: "property-proof-backend",
  deps: { store: s3() },
  build: node({
    module: import.meta.url,
    dir: "dist",
    entry: "composer-entry.js",
    dependencies: "external",
  }),
});
