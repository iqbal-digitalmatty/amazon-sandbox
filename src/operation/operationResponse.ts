import type { UnifiedValidationPass } from "../validation/validationTypes.js";
import type { OperationContext } from "./operationTypes.js";

/** Builds the OperationContext for a locally handled operation. */
export function respond(validationResult: UnifiedValidationPass, statusCode: number, body?: unknown): Promise<OperationContext> {
  return Promise.resolve({
    statusCode,
    operationId: validationResult.operationId,
    apiName: validationResult.apiName,
    apiVersion: validationResult.apiVersion,
    pathParams: validationResult.pathParams,
    queryParams: validationResult.queryParams,
    body: validationResult.body,
    operation: validationResult.operation,
    resolvedEntities: validationResult.resolvedEntities,
    data: body === undefined ? {} : { body },
  });
}

export function respondError(validationResult: UnifiedValidationPass, statusCode: number, message: string, code = "BadRequest"): Promise<OperationContext> {
  return respond(validationResult, statusCode, { errors: [{ code, message }] });
}
