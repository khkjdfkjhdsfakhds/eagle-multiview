'use strict';

(function exposeNovelAIMetadata(root, factory) {
  const nodeModelApi = typeof module === 'object' && module.exports
    ? (() => { try { return require('./ai-model-metadata'); } catch { return null; } })()
    : null;
  const api = factory(() => nodeModelApi || root?.EagleMVAIModelMetadata || null);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.EagleMVNovelAIMetadata = api;
})(typeof window !== 'undefined' ? window : globalThis, getModelApi => {
  const EXIF_COMMENT_PREFIXES = ['ASCII\0\0\0', 'UNICODE\0', 'JIS\0\0\0\0\0'];
  const paramText = value => value && typeof value === 'object' ? JSON.stringify(value) : String(value);

  function parseCommentObject(comment) {
    if (comment && typeof comment === 'object' && !Array.isArray(comment)) return comment;
    if (typeof comment !== 'string') return null;
    const trimmed = comment.replace(/^[\0\ufeff]+/, '').trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  function stripExifUserCommentPrefix(text) {
    let value = String(text ?? '').replace(/^[\0\ufeff]+/, '');
    for (const prefix of EXIF_COMMENT_PREFIXES) {
      if (value.startsWith(prefix)) {
        value = value.slice(prefix.length);
        break;
      }
    }
    return value.replace(/\0+$/, '').trim();
  }

  function isExplicitNovelAIModel(value, modelApi) {
    if (modelApi?.isExplicitNovelAIModelName) return modelApi.isExplicitNovelAIModelName(value);
    const text = String(value ?? '').trim();
    if (!text || /^(?:novelai|cleaned)$/i.test(text)) return false;
    return /(?:novelai diffusion v\d|diffusionmodelmetaname\.naiv|\bnai-diffusion-)/i.test(text);
  }

  function parseNovelAI(description, comment, software = '', source = '') {
    if (description !== undefined && description !== null && typeof description !== 'string') return null;
    const descText = typeof description === 'string' ? description : '';
    const hasDescription = descText.trim().length > 0;
    const data = parseCommentObject(comment);
    const hasCommentObj = data !== null;
    const hasRawComment = comment !== undefined && comment !== null && (typeof comment !== 'string' || comment.trim().length > 0);

    const softwareText = String(software ?? '');
    const sourceText = String(source ?? '');
    const modelApi = getModelApi();
    const explicitModelInMeta = isExplicitNovelAIModel(sourceText, modelApi) || isExplicitNovelAIModel(softwareText, modelApi);

    if (!hasDescription && !hasCommentObj && (hasRawComment || !explicitModelInMeta)) return null;

    const explicitNovelAi = /\bNovelAI\b/i.test(softwareText) || /\bNovelAI\b|DiffusionModelMetaName\.NAIv/i.test(sourceText) || explicitModelInMeta;
    const hasGenerationFields = hasCommentObj && (
      data.request_type !== undefined ||
      Number.isFinite(data.steps) ||
      data.v4_prompt !== undefined ||
      data.sampler !== undefined ||
      (typeof data.uc === 'string' && (Number.isFinite(data.steps) || Number.isFinite(data.seed) || typeof data.prompt === 'string'))
    );
    const generationSignature = hasCommentObj && (
      (typeof data.uc === 'string' && Number.isFinite(data.steps) && Number.isFinite(data.seed)) ||
      (typeof data.uc === 'string' && (typeof data.prompt === 'string' || (data.v4_prompt && typeof data.v4_prompt === 'object')))
    );
    const allowModelOnly = !hasDescription && !hasRawComment && explicitModelInMeta;
    if (!(allowModelOnly || (explicitNovelAi ? (hasDescription || hasGenerationFields) : generationSignature))) return null;

    const obj = data || {};
    const positiveCaption = obj.v4_prompt?.caption;
    const negativeCaption = obj.v4_negative_prompt?.caption;
    const firstText = (...values) => values.find(value => typeof value === 'string' && value.trim().length > 0) || '';
    const result = {
      format: 'NovelAI',
      positive: firstText(descText, obj.prompt, positiveCaption?.base_caption),
      negative: firstText(obj.uc, negativeCaption?.base_caption, obj.negative_prompt),
      characters: [],
      params: {},
      loras: [],
      workflow: null
    };
    const characters = Array.isArray(positiveCaption?.char_captions) ? positiveCaption.char_captions : [];
    result.characters = characters.flatMap((character, index) => {
      const positive = firstText(character?.char_caption);
      return positive ? [{ index: index + 1, positive }] : [];
    });
    for (const [key, target] of [['steps', 'Steps'], ['scale', 'CFG scale'], ['seed', 'Seed'], ['sampler', 'Sampler'], ['strength', 'Strength'], ['noise', 'Noise'], ['request_type', 'Type']]) {
      if (obj[key] !== undefined) result.params[target] = paramText(obj[key]);
    }
    if (obj.width && obj.height) result.params.Size = `${obj.width}x${obj.height}`;

    if (modelApi?.extractNovelAIModel && modelApi?.attachModelMetadata) {
      const extractedModel = modelApi.extractNovelAIModel({ source, commentData: obj, software });
      modelApi.attachModelMetadata(result, 'novelai', extractedModel);
    } else {
      const fallbackModel = obj.model !== undefined ? paramText(obj.model)
        : (isExplicitNovelAIModel(sourceText, null) ? sourceText.trim()
          : (isExplicitNovelAIModel(softwareText, null) ? softwareText.trim() : ''));
      if (fallbackModel) result.params.Model = fallbackModel;
      result.model = fallbackModel;
      result.modelFamily = '';
    }
    const hasNonModelParams = Object.keys(result.params).some(key => key !== 'Model' && key !== 'Model family');
    if (!hasDescription && !hasCommentObj && !result.positive && !result.negative && !result.characters.length && !hasNonModelParams) {
      result.partial = true;
    }
    return result;
  }

  function parseNovelAIExif(comment) {
    if (typeof comment !== 'string') return null;
    const cleaned = stripExifUserCommentPrefix(comment);
    if (!cleaned.startsWith('{')) return null;
    try {
      const bundle = JSON.parse(cleaned);
      if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) return null;
      if (bundle.Description !== undefined || bundle.Comment !== undefined) {
        return parseNovelAI(bundle.Description, bundle.Comment, bundle.Software, bundle.Source);
      }
      if (
        bundle.uc !== undefined ||
        bundle.v4_prompt !== undefined ||
        (/\bNovelAI\b/i.test(String(bundle.Software ?? '')) && (bundle.request_type !== undefined || Number.isFinite(bundle.steps) || bundle.sampler !== undefined))
      ) {
        return parseNovelAI(bundle.Description, bundle, bundle.Software, bundle.Source);
      }
      if (bundle.Software !== undefined || bundle.Source !== undefined) {
        return parseNovelAI(bundle.Description, bundle.Comment, bundle.Software, bundle.Source);
      }
      return null;
    } catch { return null; }
  }

  function loraWeight(value) {
    const number = Number.parseFloat(value);
    return Number.isFinite(number) ? number : 1;
  }

  function collectPromptLoras(positive, loras) {
    const loraPattern = /<lora:([^:>]+):([^>]+)>/gi;
    let match;
    while ((match = loraPattern.exec(positive))) {
      loras.push({ name: match[1], weight: loraWeight(match[2]) });
    }
  }

  function finalizeOtherAIModel(result, rawText, paramModel) {
    const modelApi = getModelApi();
    if (modelApi?.attachModelMetadata) {
      const candidate = paramModel || (modelApi.extractOtherAIModel ? modelApi.extractOtherAIModel(rawText) : '');
      const alreadyClean = !paramModel && Boolean(candidate);
      modelApi.attachModelMetadata(result, 'other_ai', candidate, { alreadyClean });
    } else {
      if (paramModel && !result.params.Model) result.params.Model = paramModel;
      result.model = typeof result.params.Model === 'string' ? result.params.Model : '';
      result.modelFamily = '';
    }
    return result;
  }

  function parseSwarmUI(text) {
    if (!text.includes('sui_image_params') || !text.trimStart().startsWith('{')) return null;
    let parsed;
    try { parsed = JSON.parse(text); } catch { return null; }
    const sp = parsed?.sui_image_params;
    if (!sp || typeof sp !== 'object' || Array.isArray(sp)) return null;
    if (typeof sp.prompt !== 'string' && typeof sp.model !== 'string' && sp.steps === undefined && sp.seed === undefined) {
      return null;
    }
    const positive = typeof sp.prompt === 'string' ? sp.prompt.trim() : '';
    const negative = typeof sp.negativeprompt === 'string'
      ? sp.negativeprompt.trim()
      : (typeof sp.negative_prompt === 'string' ? sp.negative_prompt.trim() : '');
    const result = { format: 'SwarmUI', positive, negative, params: {}, loras: [], workflow: null };
    const cfg = sp.cfgscale !== undefined ? sp.cfgscale : sp.cfg_scale;
    if (sp.steps !== undefined) result.params.Steps = String(sp.steps);
    if (sp.sampler) result.params.Sampler = String(sp.sampler);
    if (sp.scheduler) result.params.Scheduler = String(sp.scheduler);
    if (cfg !== undefined) result.params['CFG scale'] = String(cfg);
    if (sp.seed !== undefined) result.params.Seed = String(sp.seed);
    if (sp.width && sp.height) result.params.Size = `${sp.width}x${sp.height}`;
    if (Array.isArray(sp.loras)) {
      const weights = Array.isArray(sp.loraweights) ? sp.loraweights : [];
      sp.loras.forEach((name, index) => {
        const cleanName = String(name ?? '').trim();
        if (cleanName) result.loras.push({ name: cleanName, weight: loraWeight(weights[index]) });
      });
    }
    collectPromptLoras(positive, result.loras);
    const paramModel = typeof sp.model === 'string' ? sp.model.trim() : '';
    return finalizeOtherAIModel(result, text, paramModel);
  }

  function parseA1111(text) {
    if (typeof text !== 'string' || !text) return null;
    const swarm = parseSwarmUI(text);
    if (swarm) return swarm;
    if (!/(?:Steps|Sampler):\s*/i.test(text)) return null;
    const lines = text.trim().split(/\r?\n/);
    const parameterLine = lines.findIndex(line => /^(Steps|Sampler|CFG scale|Seed|Size|Model|Denoising strength|Clip skip|Version|VAE|Schedule type):/i.test(line.trim()));
    const negativeLine = lines.findIndex(line => /^Negative prompt:/i.test(line.trim()));
    const endPrompt = parameterLine >= 0 ? parameterLine : lines.length;
    const result = { format: 'Automatic1111 / FORGE', positive: lines.slice(0, negativeLine >= 0 ? negativeLine : endPrompt).join('\n').trim(), negative: '', params: {}, loras: [], workflow: null };
    if (negativeLine >= 0) {
      result.negative = lines.slice(negativeLine, endPrompt >= negativeLine ? endPrompt : lines.length).join('\n').replace(/^Negative prompt:\s*/i, '').trim();
    }
    if (parameterLine >= 0) {
      const parameterText = lines.slice(parameterLine).join(', ');
      // The key in the lookahead may not cross a comma: an unbounded key made
      // each split rescan the rest of the line (quadratic on long parameters).
      for (const part of parameterText.split(/,\s*(?=[A-Z][^:,]*:)/)) {
        const colon = part.indexOf(':');
        if (colon > 0) result.params[part.slice(0, colon).trim()] = part.slice(colon + 1).trim().replace(/^"|"$/g, '');
      }
    }
    collectPromptLoras(result.positive, result.loras);
    const paramModel = typeof result.params.Model === 'string' ? result.params.Model.trim() : '';
    return finalizeOtherAIModel(result, text, paramModel);
  }

  // Stealth payloads hold NovelAI's JSON bundle or SD WebUI/Forge parameters.
  function parseStealthText(text) {
    return parseNovelAIExif(text) || parseA1111(text);
  }
  return { parseNovelAI, parseNovelAIExif, parseA1111, parseStealthText, loraWeight, stripExifUserCommentPrefix };
});
