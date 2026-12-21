// @ts-check
import { appRoot } from "@prisma/composer";
import { storage } from "@prisma/composer-prisma-cloud/storage";
import propertyProofBackendService from "./backend/service.mjs";

export default appRoot("gorgeous-scarlet-giraffe", ({ provision }) => {
  const documentStorage = provision(storage({ name: "property-proof-documents" }));
  provision(propertyProofBackendService, {
    id: "propertyproofbackend",
    deps: { store: documentStorage.store },
  });
});
