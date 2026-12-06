/** OpenAPI 3 document — access tiers per coding-standard HTTP API access docs. */
export const openApiSpec = {
  openapi: "3.0.3",
  info: {
    title: "atelier",
    version: "0.2.0",
    description:
      "Gated git markdown workshop API. The gate is the sole writer to protected main.",
  },
  servers: [{ url: "/", description: "atelier gate" }],
  security: [],
  components: {
    securitySchemes: {
      BearerAuth: {
        type: "http",
        scheme: "bearer",
        description:
          "API key (plaintext or sha256 hash), break-glass key, or Identyclaw Passport JWT",
      },
    },
    parameters: {
      IdempotencyKey: {
        name: "Idempotency-Key",
        in: "header",
        required: false,
        schema: { type: "string" },
        description: "Optional retry key; also accepts Change-Id",
      },
    },
    schemas: {
      Error: {
        type: "object",
        required: ["error", "requestId", "timestamp"],
        properties: {
          error: {
            type: "object",
            required: ["code", "message"],
            properties: {
              code: { type: "string" },
              message: { type: "string" },
              details: { type: "object", additionalProperties: true },
            },
          },
          requestId: { type: "string" },
          timestamp: { type: "string", format: "date-time" },
        },
      },
      Document: {
        type: "object",
        description: "Public document projection",
      },
    },
    responses: {
      Unauthorized: {
        description: "Missing or invalid credential",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
          },
        },
      },
      Forbidden: {
        description: "Authenticated but not permitted",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
          },
        },
      },
    },
  },
  paths: {
    "/health": {
      get: {
        security: [],
        "x-access-level": "public",
        summary: "Liveness",
        responses: {
          "200": {
            description: "{ status, timestamp }",
          },
        },
      },
    },
    "/v1/openapi.json": {
      get: {
        security: [],
        "x-access-level": "public",
        summary: "This OpenAPI document",
        responses: { "200": { description: "openapi" } },
      },
    },
    "/v1/tip": {
      get: {
        security: [{ BearerAuth: [] }],
        "x-access-level": "authenticated",
        summary: "Current commit sha",
        responses: {
          "200": { description: "sha" },
          "401": { $ref: "#/components/responses/Unauthorized" },
        },
      },
    },
    "/v1/docs": {
      get: {
        security: [{ BearerAuth: [] }],
        "x-access-level": "authenticated",
        summary: "List documents (includes warnings)",
        responses: {
          "200": { description: "docs" },
          "401": { $ref: "#/components/responses/Unauthorized" },
        },
      },
    },
    "/v1/docs/{id}": {
      get: {
        security: [{ BearerAuth: [] }],
        "x-access-level": "authenticated",
        summary: "Get document by id",
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        responses: {
          "200": { description: "doc" },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "404": { description: "missing" },
        },
      },
    },
    "/v1/docs/{id}/history": {
      get: {
        security: [{ BearerAuth: [] }],
        "x-access-level": "authenticated",
        summary: "Git + frontmatter event history",
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
          {
            name: "limit",
            in: "query",
            schema: { type: "integer", default: 20 },
          },
        ],
        responses: {
          "200": { description: "history" },
          "401": { $ref: "#/components/responses/Unauthorized" },
        },
      },
    },
    "/v1/history": {
      get: {
        security: [{ BearerAuth: [] }],
        "x-access-level": "authenticated",
        summary: "History by path or id",
        parameters: [
          { name: "path", in: "query", schema: { type: "string" } },
          { name: "id", in: "query", schema: { type: "string" } },
          { name: "limit", in: "query", schema: { type: "integer" } },
        ],
        responses: {
          "200": { description: "history" },
          "401": { $ref: "#/components/responses/Unauthorized" },
        },
      },
    },
    "/v1/views/{name}": {
      get: {
        security: [{ BearerAuth: [] }],
        "x-access-level": "authenticated",
        summary: "Named work views",
        parameters: [
          {
            name: "name",
            in: "path",
            required: true,
            schema: {
              type: "string",
              enum: [
                "active",
                "backlog",
                "planned-backlog",
                "unplanned-backlog",
                "overdue",
                "by-owner",
                "by-team",
              ],
            },
          },
          { name: "team", in: "query", schema: { type: "string" } },
        ],
        responses: {
          "200": { description: "view" },
          "401": { $ref: "#/components/responses/Unauthorized" },
        },
      },
    },
    "/v1/workflow/drift": {
      get: {
        security: [{ BearerAuth: [] }],
        "x-access-level": "authenticated",
        summary: "Compare meta/workflow.md to code authority",
        responses: {
          "200": { description: "findings" },
          "401": { $ref: "#/components/responses/Unauthorized" },
        },
      },
    },
    "/v1/teams": {
      post: {
        security: [{ BearerAuth: [] }],
        "x-access-level": "authenticated",
        summary: "Create team markdown",
        parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
        responses: {
          "201": { description: "created" },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/v1/work": {
      post: {
        security: [{ BearerAuth: [] }],
        "x-access-level": "authenticated",
        summary: "Create work (backlog unless owner=self+due_date)",
        parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
        responses: {
          "201": { description: "created" },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/v1/work/{id}/claim": {
      post: {
        security: [{ BearerAuth: [] }],
        "x-access-level": "authenticated",
        summary: "Claim unowned work",
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        responses: {
          "200": { description: "claimed" },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/v1/work/{id}": {
      patch: {
        security: [{ BearerAuth: [] }],
        "x-access-level": "authenticated",
        summary: "Owner edit / transfer / fields",
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
          { $ref: "#/components/parameters/IdempotencyKey" },
        ],
        responses: {
          "200": { description: "patched" },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/v1/work/{id}/events/{type}": {
      post: {
        security: [{ BearerAuth: [] }],
        "x-access-level": "authenticated",
        summary: "Fire status event",
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
          {
            name: "type",
            in: "path",
            required: true,
            schema: {
              type: "string",
              enum: ["complete", "abandon", "duplicate", "unsatisfactory"],
            },
          },
          { $ref: "#/components/parameters/IdempotencyKey" },
        ],
        responses: {
          "200": { description: "event applied" },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/v1/proposals": {
      get: {
        security: [{ BearerAuth: [] }],
        "x-access-level": "authenticated",
        summary: "List agent proposal refs",
        parameters: [
          { name: "actor", in: "query", schema: { type: "string" } },
        ],
        responses: {
          "200": { description: "refs" },
          "401": { $ref: "#/components/responses/Unauthorized" },
        },
      },
    },
    "/v1/proposals/promote": {
      post: {
        security: [{ BearerAuth: [] }],
        "x-access-level": "authenticated",
        summary: "Gated merge of refs/heads/agent/<actor>/* into main",
        responses: {
          "200": { description: "promoted" },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/v1/ops/breakglass": {
      post: {
        security: [{ BearerAuth: [] }],
        "x-access-level": "privileged",
        summary: "Clear/transfer stuck owners (break-glass key only)",
        description:
          "Requires ATELIER_BREAKGLASS_KEY bearer. Not a user class; maintenance only.",
        responses: {
          "200": { description: "updated" },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
  },
} as const;
