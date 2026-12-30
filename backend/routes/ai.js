const express = require('express');
const router = express.Router();
const { GoogleGenerativeAI } = require('@google/generative-ai');
const AIRequest = require('../models/AIRequest');
const { protect } = require('../middleware/authMiddleware');

const ALLOWED_GOALS = ["lose_fat", "build_muscle", "maintain", "improve_endurance"];
const ALLOWED_LEVELS = ["beginner", "intermediate", "advanced"];
const ALLOWED_EQUIPMENT = ["no_equipment", "minimal", "home_gym", "full_gym"];
const ALLOWED_DURATIONS = [15, 30, 45, 60, 90, 120];
const ALLOWED_GENDERS = ["male", "female", "other"];

const DEFAULT_MODELS = ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite'];
const REQUEST_TIMEOUT_MS = 30000;

const getModelCandidates = () => {
  const configured = process.env.GEMINI_MODEL;
  return configured ? [configured, ...DEFAULT_MODELS.filter((m) => m !== configured)] : DEFAULT_MODELS;
};

const withTimeout = (promise, ms, label) =>
  Promise.race([
    promise,
    new Promise((_, reject) => {
      const err = new Error(`${label} timed out after ${ms}ms`);
      err.status = 504;
      setTimeout(() => reject(err), ms).unref?.();
    }),
  ]);

const generateWithFallback = async (prompt, generationConfig) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    const err = new Error('GEMINI_API_KEY is not configured on the server.');
    err.status = 503;
    throw err;
  }

  const genAI = new GoogleGenerativeAI(apiKey);
  const candidates = getModelCandidates();
  let lastError;

  for (const modelName of candidates) {
    try {
      const model = genAI.getGenerativeModel(
        generationConfig ? { model: modelName, generationConfig } : { model: modelName }
      );
      const result = await withTimeout(
        model.generateContent(prompt),
        REQUEST_TIMEOUT_MS,
        `Gemini (${modelName})`
      );
      const text = result.response.text();
      if (!text) {
        throw new Error(`Empty response from ${modelName}`);
      }
      return { text, modelName };
    } catch (error) {
      lastError = error;
      console.error(`Gemini attempt failed [${modelName}]:`, error.status || '', error.message || error);
    }
  }

  throw lastError;
};

const parseJsonResponse = (text) => {
  const cleaned = String(text || '')
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new SyntaxError('Gemini returned invalid JSON');
  }
};

// Ensure user has an active membership or is an admin
const paidMemberGuard = (req, res, next) => {
  if (req.user.role === 'admin') return next();
  const { membershipStatus, membershipExpiry } = req.user;
  if (membershipStatus !== 'active') return res.status(403).json({ message: 'No active membership.' });
  if (membershipExpiry && new Date(membershipExpiry) < new Date()) return res.status(403).json({ message: 'Membership expired.' });
  next();
};

router.post('/plan', protect, paidMemberGuard, async (req, res) => {
  try {
    const age = Number(req.body.age);
    const height = Number(req.body.height);
    const weight = Number(req.body.weight);
    const daysPerWeek = Number(req.body.daysPerWeek);
    const workoutDuration = Number(req.body.workoutDuration);
    const { gender, goal, fitnessLevel, equipmentAvailable } = req.body;

    // Input validation
    if (!Number.isFinite(age) || age <= 0 || age > 100) return res.status(400).json({ message: 'Invalid age' });
    if (!Number.isFinite(height) || height <= 0 || height > 300) return res.status(400).json({ message: 'Invalid height' });
    if (!Number.isFinite(weight) || weight <= 0 || weight > 500) return res.status(400).json({ message: 'Invalid weight' });
    if (!ALLOWED_GENDERS.includes(gender)) return res.status(400).json({ message: 'Invalid gender' });
    if (!ALLOWED_GOALS.includes(goal)) return res.status(400).json({ message: 'Invalid goal' });
    if (!ALLOWED_LEVELS.includes(fitnessLevel)) return res.status(400).json({ message: 'Invalid fitness level' });
    if (!Number.isFinite(daysPerWeek) || daysPerWeek < 1 || daysPerWeek > 7) return res.status(400).json({ message: 'Invalid days per week' });
    if (!ALLOWED_DURATIONS.includes(workoutDuration)) return res.status(400).json({ message: 'Invalid duration' });
    if (!ALLOWED_EQUIPMENT.includes(equipmentAvailable)) return res.status(400).json({ message: 'Invalid equipment' });

    const prompt = `Act as an AI fitness planning assistant. Generate a concise 4-week fitness plan.

User Profile:
- Age: ${age}, Gender: ${gender}
- Height: ${height}cm, Weight: ${weight}kg
- Goal: ${goal.replace('_', ' ')}
- Fitness Level: ${fitnessLevel}
- Days Per Week: ${daysPerWeek}
- Workout Duration: ${workoutDuration} minutes
- Equipment: ${equipmentAvailable.replace('_', ' ')}

Keep it concise (max 4 exercises per day, max 6 words per exercise, max 4 tips). Include schedule entries for all 4 weeks matching Days Per Week.
Return ONLY a valid JSON object in exactly this structure:
{
  "weeks": [
    { "week": 1, "focus": "...", "schedule": [ { "day": "Monday", "workout": "...", "exercises": ["..."], "duration": "${workoutDuration} min" } ] },
    { "week": 2, "focus": "...", "schedule": [] },
    { "week": 3, "focus": "...", "schedule": [] },
    { "week": 4, "focus": "...", "schedule": [] }
  ],
  "dietPlan": { "breakfast": "...", "lunch": "...", "dinner": "...", "snacks": "..." },
  "tips": ["..."],
  "disclaimer": "This plan is AI-generated for general guidance only. Consult a professional before starting."
}`;

    // Call Gemini API with fast model + fallback + timeout
    const { text, modelName } = await generateWithFallback(prompt, {
      responseMimeType: 'application/json',
      maxOutputTokens: 4096,
    });
    const planJson = parseJsonResponse(text);
    if (!Array.isArray(planJson?.weeks) || planJson.weeks.length === 0) {
      throw new SyntaxError(`Invalid plan structure from ${modelName}`);
    }

    // Async audit log
    AIRequest.create({
      userId: req.user._id,
      inputParams: { age, height, weight, gender, goal, fitnessLevel, daysPerWeek, workoutDuration, equipmentAvailable },
      response: planJson,
    }).catch(console.error);

    res.json(planJson);
  } catch (error) {
    console.error('Gemini Plan Error:', error.status || '', error.message || error);
    const status = [429, 503, 504].includes(error.status) ? error.status : 500;
    const message =
      status === 503
        ? error.message
        : status === 504
        ? 'AI plan generation timed out. Please try again.'
        : status === 429
        ? 'AI service is busy right now. Please wait a moment and try again.'
        : 'Failed to generate fitness plan.';
    res.status(status).json({ message });
  }
});


router.post('/chat', protect, async (req, res) => {
  try {
    const prompt = typeof req.body.prompt === 'string' ? req.body.prompt.trim() : '';
    if (!prompt) return res.status(400).json({ message: 'Prompt is required.' });

    const systemPrompt = `You are the VM Fitness Gemini AI Coach. Answer the following fitness-related question concisely and professionally: ${prompt}`;

    const { text } = await generateWithFallback(systemPrompt);

    // Async audit log
    AIRequest.create({ userId: req.user._id, inputParams: { chat: prompt }, response: { reply: text } }).catch(console.error);

    res.json({ response: text });
  } catch (error) {
    console.error('Gemini Chat Error:', error.status || '', error.message || error);
    const status = [429, 503, 504].includes(error.status) ? error.status : 500;
    const message =
      status === 503
        ? error.message
        : status === 504
        ? 'AI response timed out. Please try again.'
        : status === 429
        ? 'AI service is busy right now. Please wait a moment and try again.'
        : 'Failed to generate chat response. Please try again.';
    res.status(status).json({ message });
  }
});
module.exports = router;
