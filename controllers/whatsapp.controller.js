import crypto from "crypto";
import {
  WHATSAPP_BUSINESS_NUMBER,
  WHATSAPP_ACCESS_TOKEN,
  WHATSAPP_APP_SECRET,
  WHATSAPP_VERIFY_TOKEN,
} from "../config/env.js";
import { callInternalApi } from "../utils/internalApiClient.js";

/**
 * Universal phone number normalizer supporting Egyptian and International E.164 numbers.
 * Examples:
 * - "010118295474" -> "2010118295474"
 * - "+2010118295474" -> "2010118295474"
 * - "+1 415 555 2671" -> "14155552671"
 * - "+966 50 123 4567" -> "966501234567"
 * - "00971501234567" -> "971501234567"
 */
const extractAndNormalizePhoneNumber = (text) => {
  if (!text || typeof text !== "string") return null;

  // Replace leading international 00 with + and clean spaces, hyphens, and parenthesis
  const cleaned = text.trim().replace(/^00/, "+");

  // 1. Direct Egyptian local format: 010..., 011..., 012..., 015... (11 digits starting with 01)
  const egLocalMatch = cleaned.match(/(?:^|[^\d])(01[0125][0-9]{8})(?:[^\d]|$)/);
  if (egLocalMatch) {
    return `20${egLocalMatch[1].slice(1)}`; // Replace leading 0 with 20 -> 201xxxxxxxxx
  }

  // 2. International format with explicit '+' (e.g. +14155552671, +966501234567, +447911123456)
  const intlWithPlusMatch = cleaned.match(/(?:^|[^\d])\+([1-9][0-9]{6,14})(?:[^\d]|$)/);
  if (intlWithPlusMatch) {
    return intlWithPlusMatch[1]; // Digits without '+'
  }

  // 3. Digits string (7 to 15 digits according to ITU-T E.164 standard)
  const digitsOnly = cleaned.replace(/[^\d]/g, "");
  if (digitsOnly.length >= 7 && digitsOnly.length <= 15) {
    if (digitsOnly.length === 11 && digitsOnly.startsWith("01")) {
      return `20${digitsOnly.slice(1)}`;
    }
    if (!digitsOnly.startsWith("0")) {
      return digitsOnly;
    }
  }

  return null;
};

const sendMetaPayload = async (payload) => {
  if (!WHATSAPP_ACCESS_TOKEN || !WHATSAPP_BUSINESS_NUMBER) {
    throw new Error("WhatsApp access token or business number is not configured.");
  }

  const url = `https://graph.facebook.com/v25.0/${WHATSAPP_BUSINESS_NUMBER}/messages`;
  console.log(`[Meta API] POST ${url}:`, JSON.stringify(payload, null, 2));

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

const sendToMeta = async (recipientId, text) => {
  if (!recipientId || typeof recipientId !== "string" || !recipientId.trim()) {
    throw new Error("Recipient identifier is required and must be a valid non-empty string.");
  }
  if (!text || typeof text !== "string" || !text.trim()) {
    throw new Error("Message 'text' is required and must be a valid non-empty string.");
  }

  const cleanRecipient = recipientId.trim();
  const isBsuid = cleanRecipient.includes(".") || /^[A-Z]{2}\./i.test(cleanRecipient);

  const payload = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    type: "text",
    text: { body: text },
  };

  if (isBsuid) {
    payload.recipient = cleanRecipient;
  } else {
    payload.to = cleanRecipient;
  }

  return sendMetaPayload(payload);
};

const sendContactRequestTemplate = async (recipientId) => {
  const cleanRecipient = recipientId.trim();
  const isBsuid = cleanRecipient.includes(".") || /^[A-Z]{2}\./i.test(cleanRecipient);

  const payload = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    type: "template",
    template: {
      name: "verify_account_contact",
      language: {
        code: "ar",
      },
    },
  };

  if (isBsuid) {
    payload.recipient = cleanRecipient;
  } else {
    payload.to = cleanRecipient;
  }

  try {
    return await sendMetaPayload(payload);
  } catch (err) {
    // If language "ar" fails, try with "ar_EG"
    console.warn("[Meta API] Template 'ar' failed, attempting fallback to 'ar_EG'...", err.message || err);
    payload.template.language.code = "ar_EG";
    return await sendMetaPayload(payload);
  }
};

const PAYMENT_ISSUE_ERROR_CODE = 131042;
const FALLBACK_COOLDOWN_MS = 60_000;
const recentPaymentFallbackRecipients = new Map();

const handleFailedStatuses = async (statuses) => {
  if (!Array.isArray(statuses)) return;

  const now = Date.now();
  for (const statusItem of statuses) {
    if (statusItem?.status !== "failed") continue;

    const hasPaymentIssue = Array.isArray(statusItem.errors)
      && statusItem.errors.some((err) => err?.code === PAYMENT_ISSUE_ERROR_CODE);
    if (!hasPaymentIssue) continue;

    const recipient = statusItem.recipient_user_id || statusItem.recipient_id;
    if (!recipient || typeof recipient !== "string" || !recipient.trim()) continue;

    const cleanRecipient = recipient.trim();
    const lastSentAt = recentPaymentFallbackRecipients.get(cleanRecipient);
    if (lastSentAt && now - lastSentAt < FALLBACK_COOLDOWN_MS) {
      console.warn(`[Webhook] Skipping duplicate 131042 fallback message for ${cleanRecipient}.`);
      continue;
    }

    recentPaymentFallbackRecipients.set(cleanRecipient, now);
    try {
      await sendToMeta(
        cleanRecipient,
        "Automatic verification is currently unavailable. Please contact an admin to review and accept your account.\nالتحقق التلقائي غير متاح حالياً. يرجى التواصل مع الأدمن لمراجعة وقبول حسابك."
      );
      console.log(`[Webhook] Sent admin-contact fallback message to ${cleanRecipient} after 131042 failure.`);
    } catch (metaErr) {
      console.error("[Webhook] Failed to send 131042 fallback message to Meta:", metaErr.response?.data || metaErr.message || metaErr);
    }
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

  if (!req.rawBody) {
    console.error("[Signature] req.rawBody is missing. Raw buffer is strictly required for HMAC-SHA256 verification in serverless environments.");
    return false;
  }

  const expectedSignature = signature.replace(/^sha256=/, "");
  const hmac = crypto.createHmac("sha256", WHATSAPP_APP_SECRET);
  hmac.update(req.rawBody);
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

    // 1. Verify signature using rawBody buffer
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
      await handleFailedStatuses(value.statuses);
      return res.status(200).send("EVENT_RECEIVED");
    }

    if (!value.messages || !Array.isArray(value.messages) || value.messages.length === 0) {
      console.log("[Webhook] Payload does not contain any incoming messages. Returning EVENT_RECEIVED.");
      return res.status(200).send("EVENT_RECEIVED");
    }

    // 3. Extract Sender Identifiers (Phone vs BSUID)
    const message = value.messages[0];
    console.log("[Webhook] Processing incoming message object:", JSON.stringify(message, null, 2));

    const directPhone = message.from || value.contacts?.[0]?.wa_id;
    const userId = message.from_user_id || value.contacts?.[0]?.user_id;
    const replyRecipient = directPhone || userId;

    console.log("[Webhook] Extracted identifiers:", { directPhone, userId, replyRecipient });

    // =========================================================================
    // SCENARIO C: User shared Contact Info (in response to REQUEST_CONTACT_INFO)
    // =========================================================================
    if (message.type === "contacts") {
      console.log("[Webhook] Handling Scenario C: Received contacts message payload");
      const contactObj = message.contacts?.find((c) => c.origin === "contact_request") || message.contacts?.[0];
      const rawContactPhone = contactObj?.phones?.[0]?.wa_id || contactObj?.phones?.[0]?.phone;
      const sharedPhoneNumber = extractAndNormalizePhoneNumber(rawContactPhone);

      console.log("[Webhook] Extracted shared phone number:", { rawContactPhone, sharedPhoneNumber });
      const contactReplyRecipient = sharedPhoneNumber || directPhone || userId;

      if (sharedPhoneNumber && userId) {
        let token = null;

        // Retrieve persisted pending token for this BSUID from internal backend
        try {
          console.log(`[Webhook] Fetching pending token from backend for BSUID: ${userId}`);
          const pendingData = await callInternalApi("/api/v1/internal/whatsapp/pending-token", {
            userId: userId.trim(),
            action: "get",
          });
          token = pendingData?.token;
          console.log(`[Webhook] Retrieved pending token for BSUID ${userId}:`, token);
        } catch (fetchError) {
          console.warn(`[Webhook] Backend pending-token fetch notice for ${userId}:`, fetchError.message || fetchError);
        }

        if (!token) {
          console.warn(`[Webhook] No pending token found for BSUID ${userId} in Scenario C.`);
          try {
            await sendToMeta(
              contactReplyRecipient,
              "No pending verification request found. Please send your verification code first.\nلم يتم العثور على كود تحقق معلق. يرجى إرسال كود التحقق أولاً."
            );
          } catch (metaErr) {
            console.error("[Webhook] Failed to send missing pending token notice:", metaErr.response?.data || metaErr.message || metaErr);
          }
          return res.status(200).send("EVENT_RECEIVED");
        }

        // Verify token with the shared real phone number on internal backend
        console.log(`[Webhook] Verifying token with Spring backend: userId=${userId}, fromNumber=${sharedPhoneNumber}, token=${token}`);
        try {
          const springResponse = await callInternalApi("/api/v1/internal/whatsapp/verify-token", {
            userId: userId.trim(),
            fromNumber: sharedPhoneNumber.trim(),
            token: token.trim(),
          });
          console.log("[Webhook] Internal backend response:", JSON.stringify(springResponse, null, 2));

          if (springResponse && springResponse.message) {
            await sendToMeta(contactReplyRecipient, springResponse.message);
          }
        } catch (error) {
          console.error("[Webhook] Failed to verify token with Spring backend:", error.message || error);
          try {
            await sendToMeta(
              contactReplyRecipient,
              "We are experiencing a temporary technical issue. Please try again shortly.\nحدث خطأ تقني مؤقت أثناء التحقق. يرجى المحاولة مرة أخرى بعد قليل."
            );
          } catch (metaError) {
            console.error("[Webhook] Failed to send error message to Meta:", metaError.response?.data || metaError.message || metaError);
          }
        }
      } else {
        console.warn("[Webhook] Scenario C: Missing sharedPhoneNumber or userId in contacts payload.");
        if (contactReplyRecipient) {
          try {
            await sendToMeta(
              contactReplyRecipient,
              "Could not read shared contact info. Please try again.\nتعذر قراءة بيانات جهة الاتصال. يرجى المحاولة مرة أخرى."
            );
          } catch (metaErr) {
            console.error("[Webhook] Failed to send contact read error message:", metaErr.response?.data || metaErr.message || metaErr);
          }
        }
      }

      return res.status(200).send("EVENT_RECEIVED");
    }

    // =========================================================================
    // Extract message body for text / interactive / button messages
    // =========================================================================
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
      const tokenMatch = messageBody.match(/AUTH_[A-Z0-9]{8}/i);
      const token = tokenMatch ? tokenMatch[0].toUpperCase() : null;
      console.log("[Webhook] Token search result:", token ? `Found token "${token}"` : "No AUTH_ token pattern matched.");

      if (token) {
        // =======================================================================
        // SCENARIO A: Standard phone number is available
        // =======================================================================
        const normalizedDirectPhone = extractAndNormalizePhoneNumber(directPhone);
        if (normalizedDirectPhone && typeof normalizedDirectPhone === "string" && normalizedDirectPhone.trim()) {
          console.log(`[Webhook] Handling Scenario A: Standard phone verification with token="${token}", fromNumber="${normalizedDirectPhone.trim()}"`);
          try {
            const springResponse = await callInternalApi("/api/v1/internal/whatsapp/verify-token", {
              token: token.trim(),
              fromNumber: normalizedDirectPhone.trim(),
              ...(userId ? { userId: userId.trim() } : {}),
            });
            console.log("[Webhook] Internal backend response:", JSON.stringify(springResponse, null, 2));

            if (springResponse && springResponse.message) {
              await sendToMeta(replyRecipient, springResponse.message);
            }
          } catch (error) {
            console.error("[Webhook] Failed to verify token with Spring backend:", error.message || error);
            try {
              await sendToMeta(
                replyRecipient,
                "We are experiencing a temporary technical issue. Please try again shortly.\nحدث خطأ تقني مؤقت أثناء التحقق. يرجى المحاولة مرة أخرى بعد قليل."
              );
            } catch (metaError) {
              console.error("[Webhook] Failed to send error message to Meta:", metaError.response?.data || metaError.message || metaError);
            }
          }
        }
        // =======================================================================
        // SCENARIO B: Privacy/Hidden Number (BSUID user_id only)
        // =======================================================================
        else if (userId) {
          console.log(`[Webhook] Handling Scenario B: Privacy user (BSUID: ${userId}) without phone.`);
          let persistSuccess = false;

          // 1. Persist association between BSUID userId and token to backend API (stateless)
          try {
            console.log(`[Webhook] Persisting pending token for BSUID ${userId} to backend...`);
            await callInternalApi("/api/v1/internal/whatsapp/pending-token", {
              userId: userId.trim(),
              token: token.trim(),
            });
            console.log(`[Webhook] Successfully saved pending token on backend for ${userId}`);
            persistSuccess = true;
          } catch (persistError) {
            console.error(`[Webhook] Failed to persist pending token to backend for ${userId}:`, persistError.message || persistError);
          }

          if (persistSuccess) {
            // 2. Prompt user via official WhatsApp template with "Share Contact Info" button
            try {
              console.log(`[Webhook] Sending official template "verify_account_contact" to BSUID: ${userId}`);
              await sendContactRequestTemplate(userId);
              console.log("[Webhook] Official contact request template sent successfully to BSUID:", userId);
            } catch (templateError) {
              console.error("[Webhook] Failed to send contact request template to BSUID:", templateError.response?.data || templateError.message || templateError);
              try {
                await sendToMeta(
                  userId,
                  "We are experiencing a temporary technical issue. Please try again shortly.\nحدث خطأ تقني مؤقت أثناء إرسال طلب التحقق. يرجى المحاولة مرة أخرى بعد قليل."
                );
              } catch (metaErr) {
                console.error("[Webhook] Failed to send error message to Meta:", metaErr.response?.data || metaErr.message || metaErr);
              }
            }
          } else {
            try {
              await sendToMeta(
                userId,
                "We are experiencing a temporary technical issue. Please try again shortly.\nحدث خطأ تقني مؤقت أثناء حفظ كود التحقق. يرجى المحاولة مرة أخرى بعد قليل."
              );
            } catch (metaErr) {
              console.error("[Webhook] Failed to send error message to Meta:", metaErr.response?.data || metaErr.message || metaErr);
            }
          }
        } else {
          console.warn("[Webhook] Neither phone number nor BSUID userId was found.");
        }
      } else {
        console.log("[Webhook] Message contains no valid AUTH_ token. Replying with format error.");
        try {
          await sendToMeta(
            replyRecipient,
            "Invalid verification code. Please make sure to send the correct verification code starting with AUTH_ (e.g. AUTH_XXXXXXXX).\nكود التحقق غير صحيح. يرجى التأكد من إرسال كود التحقق الصحيح الذي يبدأ بـ AUTH_ (مثال: AUTH_XXXXXXXX)."
          );
        } catch (metaErr) {
          console.error("[Webhook] Failed to send invalid code error message:", metaErr.response?.data || metaErr.message || metaErr);
        }
      }
    } else {
      console.log("[Webhook] Message body is empty or unhandled type.");
    }

    // Respond 200 OK after all processing is done to prevent Vercel from freezing the Lambda function
    return res.status(200).send("EVENT_RECEIVED");
  } catch (error) {
    console.error("[Webhook] Uncaught error during webhook processing:", error);
    if (!res.headersSent) {
      return res.status(200).send("EVENT_RECEIVED");
    }
  }
};
