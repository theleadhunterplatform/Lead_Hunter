export const manualContactSchema = {
    type: "object",
    properties: {
        email: { type: ["string", "null"] },
        phone: { type: ["string", "null"] },
        clear_email: { type: "boolean" },
        clear_phone: { type: "boolean" },
        remove_email: { type: "string" },
        remove_phone: { type: "string" },
        profile_url: { type: "string" },
        profileUrl: { type: "string" },
        authorUrl: { type: "string" },
        note: { type: "string", maxLength: 500 },
        credit_cost: { type: ["number", "null"] },
        creditCost: { type: ["number", "null"] }
    },
    additionalProperties: false
};

export const labelPostSchema = {
    type: "object",
    properties: {
        status: { type: "string", enum: ["pending", "relevant", "irrelevant"] },
        is_training_data: { type: "boolean" }
    },
    additionalProperties: false
};
