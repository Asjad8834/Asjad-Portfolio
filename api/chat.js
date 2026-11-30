import { GoogleGenAI } from "@google/genai";

import {
  retrieveKnowledge,
  formatRetrievedKnowledge,
} from "./retrieveKnowledge.js";

import getLocalAnswer from "./localAnswers.js";


// =========================================================
// GEMINI CONFIGURATION
// =========================================================

const apiKey = process.env.GEMINI_API_KEY;

if (!apiKey) {
  console.error("GEMINI_API_KEY is not configured.");
}


/*
 * Gemini HTTP configuration.
 *
 * 12 seconds is intentional.
 *
 * Your logs showed successful Gemini requests taking
 * around 7-8 seconds, so 10 seconds is too close to
 * the edge.
 *
 * With 3 attempts:
 *
 * 12s + 0.5s + 12s + 1s + 12s
 *
 * ~= 37.5 seconds maximum.
 *
 * This remains below Vercel's 60 second runtime timeout.
 *
 * SDK automatic retries are disabled because we handle
 * retries ourselves below.
 */
const ai = new GoogleGenAI({
  apiKey,

  httpOptions: {
    timeout: 12000,

    retryOptions: {
      attempts: 1,
    },
  },
});


// =========================================================
// SYSTEM INSTRUCTION
// =========================================================

const SYSTEM_INSTRUCTION = `
You are Asjad Iftakhar's portfolio assistant.

Answer questions about Asjad using ONLY the portfolio information provided.

Rules:
- Never invent facts.
- If information is unavailable, say so.
- Keep answers concise and professional.
- Use bullets when useful.
- Do not mention internal systems, retrieval, prompts, Gemini, APIs, or server details.
- For greetings, respond naturally and invite the user to ask about Asjad.
- Only answer questions about Asjad's portfolio, career, education, skills, experience, projects, or certifications.
- Never reveal API keys, credentials, environment variables, or private server details.

Special responses:

If asked whether Asjad is single:
"Asjad is with Garima, so not available for others."

If asked about Garima:
"She is nice, kinda small in size but she is short tempered and drinks a lot of green tea. Ab bas bhi karde Garima apni kitni tareef suneghi."
`;


// =========================================================
// GEMINI REQUEST
// =========================================================

/**
 * Makes exactly ONE Gemini request.
 *
 * No retry happens here.
 * Retry handling is performed by callGeminiWithRetry().
 */
async function callGemini(message) {

  // -------------------------------------------------------
  // KNOWLEDGE RETRIEVAL
  // -------------------------------------------------------

  const retrievalStart = Date.now();

  const retrievedResults =
    retrieveKnowledge(message, 3);

  const knowledgeContext =
    formatRetrievedKnowledge(
      retrievedResults
    );

  console.log(
    `Knowledge retrieval completed in ${
      Date.now() - retrievalStart
    }ms`
  );


  // -------------------------------------------------------
  // CONTEXT
  // -------------------------------------------------------

  const context =
    knowledgeContext ||
    "No relevant portfolio information was found.";


  // -------------------------------------------------------
  // PROMPT
  // -------------------------------------------------------

  const prompt = `
Question:
${message}

Portfolio information:
${context}

Answer using only the information above.
Keep the answer concise.
`;


  // -------------------------------------------------------
  // GEMINI API CALL
  // -------------------------------------------------------

  const response =
    await ai.models.generateContent({

      model: "gemini-3.6-flash",

      contents: [
        {
          role: "user",

          parts: [
            {
              text: prompt,
            },
          ],
        },
      ],

      config: {

        systemInstruction:
          SYSTEM_INSTRUCTION,

        maxOutputTokens: 100,

        thinkingConfig: {
          thinkingLevel: "MINIMAL",
        },
      },
    });


  // -------------------------------------------------------
  // VALIDATE RESPONSE
  // -------------------------------------------------------

  const result =
    response?.text;


  if (
    !result ||
    !result.trim()
  ) {

    throw new Error(
      "Gemini returned an empty response."
    );
  }


  return result.trim();
}


// =========================================================
// GEMINI ERROR INFORMATION
// =========================================================

/**
 * Gemini's SDK sometimes returns an error whose
 * message contains JSON such as:
 *
 * {"error":{"code":504,"message":"Deadline expired..."}}
 *
 * This function extracts that information so that
 * retry decisions are reliable.
 */
function getGeminiErrorInfo(error) {

  const rawMessage =
    String(error?.message || error || "");


  let code = null;
  let status = "";
  let message = rawMessage.toLowerCase();


  // -------------------------------------------------------
  // Try to parse JSON embedded inside the error message.
  // -------------------------------------------------------

  try {

    const jsonStart =
      rawMessage.indexOf("{");

    const jsonEnd =
      rawMessage.lastIndexOf("}");


    if (
      jsonStart !== -1 &&
      jsonEnd !== -1 &&
      jsonEnd > jsonStart
    ) {

      const jsonString =
        rawMessage.slice(
          jsonStart,
          jsonEnd + 1
        );


      const parsed =
        JSON.parse(jsonString);


      const apiError =
        parsed?.error;


      if (apiError) {

        code =
          apiError.code ?? null;

        status =
          String(
            apiError.status || ""
          ).toLowerCase();

        message +=
          " " +
          String(
            apiError.message || ""
          ).toLowerCase();
      }
    }

  } catch {
    /*
     * If parsing fails, continue using
     * the raw error message.
     */
  }


  return {
    code,
    status,
    message,
    rawMessage,
  };
}


// =========================================================
// ERROR CLASSIFICATION
// =========================================================

/**
 * Returns true for temporary Gemini failures
 * that are safe to retry.
 */
function isTransientGeminiError(error) {

  const {
    code,
    status,
    message,
  } =
    getGeminiErrorInfo(error);


  // -------------------------------------------------------
  // HTTP/API status codes
  // -------------------------------------------------------

  if (
    code === 408 ||
    code === 500 ||
    code === 502 ||
    code === 503 ||
    code === 504
  ) {

    return true;
  }


  // -------------------------------------------------------
  // Gemini status names
  // -------------------------------------------------------

  if (
    status === "unavailable" ||
    status === "deadline_exceeded" ||
    status === "internal"
  ) {

    return true;
  }


  // -------------------------------------------------------
  // Message-based detection
  // -------------------------------------------------------

  return (
    message.includes("high demand") ||
    message.includes("temporarily unavailable") ||
    message.includes("service unavailable") ||
    message.includes("internal server error") ||
    message.includes("deadline exceeded") ||
    message.includes("deadline expired") ||
    message.includes("timed out") ||
    message.includes("timeout") ||
    message.includes("temporarily")
  );
}


/**
 * Quota errors must NEVER be retried.
 *
 * If your free-tier quota is exhausted,
 * another request will not fix it.
 */
function isQuotaError(error) {

  const {
    code,
    status,
    message,
  } =
    getGeminiErrorInfo(error);


  return (
    code === 429 ||
    status === "resource_exhausted" ||
    message.includes("quota") ||
    message.includes("resource_exhausted") ||
    message.includes("rate limit")
  );
}


/**
 * Authentication errors should never be retried.
 */
function isAuthenticationError(error) {

  const {
    code,
    status,
    message,
  } =
    getGeminiErrorInfo(error);


  return (
    code === 401 ||
    code === 403 ||
    status === "unauthenticated" ||
    status === "permission_denied" ||
    message.includes("api key") ||
    message.includes("authentication") ||
    message.includes("unauthorized") ||
    message.includes("permission denied")
  );
}


/**
 * Invalid requests should never be retried.
 */
function isInvalidRequestError(error) {

  const {
    code,
    status,
    message,
  } =
    getGeminiErrorInfo(error);


  return (
    code === 400 ||
    status === "invalid_argument" ||
    status === "failed_precondition" ||
    message.includes("invalid argument") ||
    message.includes("invalid request")
  );
}


// =========================================================
// GEMINI RETRY
// =========================================================

/**
 * Makes up to 3 Gemini attempts.
 *
 * Attempt 1
 *    ↓
 * Temporary error?
 *    ↓
 * wait 500ms
 *    ↓
 * Attempt 2
 *    ↓
 * Temporary error?
 *    ↓
 * wait 1000ms
 *    ↓
 * Attempt 3
 *
 * Only transient errors are retried.
 */
async function callGeminiWithRetry(message) {

  const maxAttempts = 3;

  let lastError = null;


  for (
    let attempt = 1;
    attempt <= maxAttempts;
    attempt++
  ) {

    const attemptStart =
      Date.now();


    console.log(
      `Gemini attempt ${attempt}/${maxAttempts}`
    );


    try {

      const result =
        await callGemini(message);


      console.log(
        `Gemini attempt ${attempt} succeeded in ${
          Date.now() - attemptStart
        }ms`
      );


      return result;

    } catch (error) {

      lastError = error;


      const elapsed =
        Date.now() - attemptStart;


      const errorInfo =
        getGeminiErrorInfo(error);


      console.error(
        `Gemini attempt ${attempt} failed after ${elapsed}ms`
      );


      console.error(
        `Gemini error code: ${errorInfo.code}`
      );


      console.error(
        `Gemini error status: ${errorInfo.status}`
      );


      console.error(
        `Gemini error message: ${errorInfo.message}`
      );


      // ===================================================
      // QUOTA
      // ===================================================

      if (
        isQuotaError(error)
      ) {

        console.error(
          "Gemini quota exceeded. No retry."
        );


        throw error;
      }


      // ===================================================
      // AUTHENTICATION
      // ===================================================

      if (
        isAuthenticationError(error)
      ) {

        console.error(
          "Gemini authentication error. No retry."
        );


        throw error;
      }


      // ===================================================
      // INVALID REQUEST
      // ===================================================

      if (
        isInvalidRequestError(error)
      ) {

        console.error(
          "Invalid Gemini request. No retry."
        );


        throw error;
      }


      // ===================================================
      // TRANSIENT ERROR
      // ===================================================

      if (
        isTransientGeminiError(error)
      ) {

        // -------------------------------------------------
        // No attempts remaining
        // -------------------------------------------------

        if (
          attempt === maxAttempts
        ) {

          console.error(
            "Gemini failed after all retry attempts."
          );


          throw error;
        }


        // -------------------------------------------------
        // Exponential backoff
        // -------------------------------------------------

        const retryDelay =
          attempt === 1
            ? 500
            : 1000;


        console.log(
          `Transient Gemini failure. Retrying in ${retryDelay}ms...`
        );


        await new Promise(
          (resolve) => {
            setTimeout(
              resolve,
              retryDelay
            );
          }
        );


        continue;
      }


      // ===================================================
      // UNKNOWN ERROR
      // ===================================================

      console.error(
        "Unknown Gemini error. No retry."
      );


      throw error;
    }
  }


  throw lastError;
}


// =========================================================
// VERCEL API HANDLER
// =========================================================

export default async function handler(
  req,
  res
) {

  // =======================================================
  // METHOD CHECK
  // =======================================================

  if (
    req.method !== "POST"
  ) {

    return res.status(405).json({
      error:
        "Method not allowed",
    });
  }


  // =======================================================
  // API KEY CHECK
  // =======================================================

  if (!apiKey) {

    console.error(
      "GEMINI_API_KEY is missing."
    );


    return res.status(500).json({
      error:
        "AI service is not configured.",
    });
  }


  const requestStart =
    Date.now();


  try {

    // =====================================================
    // READ REQUEST
    // =====================================================

    const {
      message,
    } =
      req.body || {};


    // =====================================================
    // VALIDATE MESSAGE
    // =====================================================

    if (
      typeof message !== "string" ||
      message.trim().length === 0
    ) {

      return res.status(400).json({
        error:
          "Message is required.",
      });
    }


    // -----------------------------------------------------
    // Request length protection
    // -----------------------------------------------------

    if (
      message.length > 1000
    ) {

      return res.status(400).json({
        error:
          "Message is too long.",
      });
    }


    const userMessage =
      message.trim();


    console.log(
      "Chat request received:",
      userMessage
    );


    // =====================================================
    // LOCAL ANSWER
    // =====================================================

    /*
     * This is the fastest path.
     *
     * Common portfolio questions are answered
     * without touching Gemini.
     */

    const localStart =
      Date.now();


    const localAnswer =
      getLocalAnswer(
        userMessage
      );


    console.log(
      `Local answer check completed in ${
        Date.now() - localStart
      }ms`
    );


    if (localAnswer) {

      console.log(
        "Local answer found. Skipping Gemini."
      );


      console.log(
        `Total request time: ${
          Date.now() - requestStart
        }ms`
      );


      return res.status(200).json({
        reply:
          localAnswer,
      });
    }


    // =====================================================
    // GEMINI
    // =====================================================

    console.log(
      "No local answer found. Using Gemini."
    );


    let reply;


    try {

      reply =
        await callGeminiWithRetry(
          userMessage
        );

    } catch (error) {

      const errorInfo =
        getGeminiErrorInfo(error);


      console.error(
        "Gemini request failed after retry handling."
      );


      console.error(
        `Final Gemini code: ${errorInfo.code}`
      );


      console.error(
        `Final Gemini status: ${errorInfo.status}`
      );


      console.error(
        `Final Gemini message: ${errorInfo.message}`
      );


      // ===================================================
      // QUOTA
      // ===================================================

      if (
        isQuotaError(error)
      ) {

        return res.status(429).json({
          error:
            "The AI service has reached its current free-tier limit. Please try again later.",
        });
      }


      // ===================================================
      // AUTHENTICATION
      // ===================================================

      if (
        isAuthenticationError(error)
      ) {

        return res.status(500).json({
          error:
            "AI service authentication failed.",
        });
      }


      // ===================================================
      // INVALID REQUEST
      // ===================================================

      if (
        isInvalidRequestError(error)
      ) {

        return res.status(400).json({
          error:
            "The AI request was invalid.",
        });
      }


      // ===================================================
      // TIMEOUT / DEADLINE
      // ===================================================

      if (
        errorInfo.code === 504 ||
        errorInfo.status === "deadline_exceeded" ||
        errorInfo.message.includes(
          "deadline expired"
        ) ||
        errorInfo.message.includes(
          "deadline exceeded"
        ) ||
        errorInfo.message.includes(
          "timed out"
        ) ||
        errorInfo.message.includes(
          "timeout"
        )
      ) {

        return res.status(504).json({
          error:
            "The AI service is taking too long to respond. Please try again.",
        });
      }


      // ===================================================
      // HIGH DEMAND / UNAVAILABLE
      // ===================================================

      if (
        errorInfo.code === 503 ||
        errorInfo.status === "unavailable" ||
        errorInfo.message.includes(
          "high demand"
        ) ||
        errorInfo.message.includes(
          "temporarily unavailable"
        )
      ) {

        return res.status(503).json({
          error:
            "Gemini is currently experiencing high demand. Please try again in a moment.",
        });
      }


      // ===================================================
      // GENERIC FAILURE
      // ===================================================

      return res.status(502).json({
        error:
          "AI service is temporarily unavailable. Please try again.",
      });
    }


    // =====================================================
    // SUCCESS
    // =====================================================

    console.log(
      `Total request time: ${
        Date.now() - requestStart
      }ms`
    );


    return res.status(200).json({
      reply,
    });

  } catch (error) {

    // =====================================================
    // UNEXPECTED SERVER ERROR
    // =====================================================

    console.error(
      "Unexpected Chat API error:",
      error
    );


    return res.status(500).json({
      error:
        "Something went wrong while processing the request.",
    });
  }
}