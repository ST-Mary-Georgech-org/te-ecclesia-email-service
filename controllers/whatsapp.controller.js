import crypto from "crypto";
import {
  WHATSAPP_BUSINESS_NUMBER,
  WHATSAPP_ACCESS_TOKEN,
  WHATSAPP_APP_SECRET,
  WHATSAPP_VERIFY_TOKEN,
} from "../config/env.js";
import { callInternalApi } from "../utils/internalApiClient.js";

const sendToMeta = async (to, text) => {
  if (!to || typeof to !== "string" || !to.trim()) {
    throw new Error("Recipient 'to' phone number is required and must be a valid non-empty string.");
  }
  if (!text || typeof text !== "string" || !text.trim()) {
    throw new Error("Message 'text' is required and must be a valid non-empty string.");
  }
  if (!WHATSAPP_ACCESS_TOKEN || !WHATSAPP_BUSINESS_NUMBER) {
    throw new Error("WhatsApp access token or business number is not configured.");
  }

  const url = `https://graph.facebook.com/v25.0/${WHATSAPP_BUSINESS_NUMBER}/messages`;
  const payload = {
    messaging_product: "whatsapp",
    to: to.trim(),
    type: "text",
    text: { body: text },
  };

  console.log(`[Meta API] Sending message to: ${to.trim()}`, JSON.stringify(payload, null, 2));

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${WHATSAPP_ACCESS_TOKEN}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      let errorBody;
      try {
        errorBody = await response.json();
      } catch {
        errorBody = await response.text();
      }
      const errorMsg = typeof errorBody === "object" ? JSON.stringify(errorBody) : errorBody;
      console.error("[Meta API] Error response:", errorMsg);
      const error = new Error(`Meta API error: ${response.status} - ${errorMsg}`);
      error.response = { status: response.status, data: errorBody };
      throw error;
    }

    const data = await response.json();
    console.log("[Meta API] Message successfully sent:", JSON.stringify(data, null, 2));
    return data;
  } catch (error) {
    console.error("[Meta API] Request failed:", error.response?.data || error.message || error);
    throw error;
  }
};

export const sendWhatsAppMessage = async (req, res, next) => {
  try {
    const { to, text } = req.body ?? {};
    if (!to || typeof to !== "string" || !to.trim() || !text || typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ code: 400, message: "to and text are required non-empty strings." });
    }

    const data = await sendToMeta(to.trim(), text);
    return res.status(200).json({ status: "sent", data });
  } catch (error) {
    return next(error);
  }
};

export const verifyWebhook = (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === WHATSAPP_VERIFY_TOKEN) {
    console.log("Webhook verified");
    return res.status(200).send(challenge);
  } else {
    return res.sendStatus(403);
  }
};

const verifyWebhookSignature = (req) => {
  if (!WHATSAPP_APP_SECRET) {
    console.log("[Signature] WHATSAPP_APP_SECRET is not configured, skipping signature verification.");
    return true;
  }

  const signature = req.headers["x-hub-signature-256"];
  if (!signature) {
    console.warn("[Signature] Missing X-Hub-Signature-256 header in webhook request.");
    return false;
  }

  const expectedSignature = signature.replace(/^sha256=/, "");
  const hmac = crypto.createHmac("sha256", WHATSAPP_APP_SECRET);
  if (req.rawBody) {
    hmac.update(req.rawBody);
  } else if (req.body) {
    hmac.update(JSON.stringify(req.body));
  }
  const actualSignature = hmac.digest("hex");

  const expectedBuffer = Buffer.from(expectedSignature, "utf8");
  const actualBuffer = Buffer.from(actualSignature, "utf8");

  if (expectedBuffer.length !== actualBuffer.length) {
    console.warn(`[Signature] Signature length mismatch. Expected: ${expectedSignature.length}, Actual: ${actualSignature.length}`);
    return false;
  }

  const isValid = crypto.timingSafeEqual(expectedBuffer, actualBuffer);
  if (!isValid) {
    console.warn("[Signature] Signature hash mismatch.");
  } else {
    console.log("[Signature] Signature successfully verified.");
  }
  return isValid;
};

export const handleWebhook = async (req, res) => {
  try {
    console.log("==================== [WhatsApp Webhook Incoming] ====================");
    console.log("Headers:", JSON.stringify(req.headers, null, 2));
    console.log("Request Body:", JSON.stringify(req.body, null, 2));
    console.log("=====================================================================");

    // 1. Verify signature
    if (!verifyWebhookSignature(req)) {
      console.warn("[Webhook] Signature verification failed. Returning 403.");
      return res.sendStatus(403);
    }

    const body = req.body;
    if (body?.object !== "whatsapp_business_account") {
      console.warn(`[Webhook] Unknown object type: "${body?.object}". Expected "whatsapp_business_account". Returning 404.`);
      return res.sendStatus(404);
    }

    // 2. Validate and Filter Incoming Webhooks
    const value = body.entry?.[0]?.changes?.[0]?.value;

    if (!value) {
      console.log("[Webhook] No 'value' found in entry[0].changes[0]. Returning EVENT_RECEIVED.");
      return res.status(200).send("EVENT_RECEIVED");
    }

    if (value.statuses) {
      console.log("[Webhook] Received status update event (sent/delivered/read receipt):", JSON.stringify(value.statuses, null, 2));
      return res.status(200).send("EVENT_RECEIVED");
    }

    if (!value.messages || !Array.isArray(value.messages) || value.messages.length === 0) {
      console.log("[Webhook] Payload does not contain any incoming messages. Returning EVENT_RECEIVED.");
      return res.status(200).send("EVENT_RECEIVED");
    }

    // 3. Safely Extract Sender Phone Number & Message
    const message = value.messages[0];
    console.log("[Webhook] Processing incoming message object:", JSON.stringify(message, null, 2));

    const fromNumber = message.from || value.contacts?.[0]?.wa_id;
    console.log("[Webhook] Extracted sender phone (fromNumber):", fromNumber);

    let messageBody = "";
    if (message.type === "text" && message.text?.body) {
      messageBody = message.text.body;
    } else if (message.type === "button" && (message.button?.text || message.button?.payload)) {
      messageBody = message.button.text || message.button.payload;
    } else if (message.type === "interactive") {
      messageBody =
        message.interactive?.button_reply?.id ||
        message.interactive?.button_reply?.title ||
        message.interactive?.list_reply?.id ||
        message.interactive?.list_reply?.title ||
        "";
    } else if (message.text?.body) {
      messageBody = message.text.body;
    }

    console.log(`[Webhook] Extracted messageType: "${message.type}", messageBody: "${messageBody}"`);

    if (messageBody && typeof messageBody === "string") {
      // Check for AUTH_ token (case insensitive matching)
      const tokenMatch = messageBody.match(/AUTH_[A-Z0-9]{8}/i);
      const token = tokenMatch ? tokenMatch[0].toUpperCase() : null;
      console.log("[Webhook] Token search result:", token ? `Found token "${token}"` : "No AUTH_ token pattern matched.");

      // 4. Ensure internal API call is ONLY executed if fromNumber and token are valid non-empty strings
      if (typeof fromNumber === "string" && fromNumber.trim() && typeof token === "string" && token.trim()) {
        console.log(`[Webhook] Calling internal backend API with token="${token.trim()}", fromNumber="${fromNumber.trim()}"`);
        try {
          const springResponse = await callInternalApi("/api/v1/internal/whatsapp/verify-token", {
            token: token.trim(),
            fromNumber: fromNumber.trim(),
          });
          console.log("[Webhook] Internal backend response:", JSON.stringify(springResponse, null, 2));

          // 5. Send bilingual response back based on Spring's validation status
          if (springResponse && springResponse.message) {
            console.log("[Webhook] Forwarding response message to user via Meta API...");
            await sendToMeta(fromNumber.trim(), springResponse.message);
          } else {
            console.log("[Webhook] Backend response has no message string to send.");
          }
        } catch (error) {
          console.error("[Webhook] Failed to verify token with Spring backend:", error.message || error);
          try {
            console.log("[Webhook] Sending error message to user via Meta API...");
            await sendToMeta(
              fromNumber.trim(),
              "An error occurred during verification. Please try again later.\nحدث خطأ أثناء التحقق. يرجى المحاولة مرة أخرى لاحقًا."
            );
          } catch (metaError) {
            console.error("[Webhook] Failed to send error message to Meta:", metaError.response?.data || metaError.message || metaError);
          }
        }
      } else {
        console.log(`[Webhook] Skipped backend call - fromNumber ("${fromNumber}") or token ("${token}") is missing or invalid.`);
      }
    } else {
      console.log("[Webhook] Message body is empty. Nothing to verify.");
    }

    // Respond 200 OK after all processing is done to prevent Vercel from freezing the Lambda function
    return res.status(200).send("EVENT_RECEIVED");
  } catch (error) {
    console.error("[Webhook] Uncaught error during webhook processing:", error);
    // Even on error, we should return 200 so Meta doesn't infinitely retry unless we want them to
    if (!res.headersSent) {
      return res.status(200).send("EVENT_RECEIVED");
    }
  }
};
