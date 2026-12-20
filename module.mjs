// @ts-check
import { appRoot } from "@prisma/composer";
import propertyProofBackendService from "./backend/service.mjs";

export default appRoot("gorgeous-scarlet-giraffe", ({ provision }) => {
  provision(propertyProofBackendService, { id: "propertyproofbackend" });
});
