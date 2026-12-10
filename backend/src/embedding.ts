import { config } from './config.js';
import { HttpError } from './errors.js';
import { ollama } from './ollama.js';

const BATCH_SIZE = 32;

// Qwen3 embedding models expect a question and a passage to be embedded differently:
// the passage as it is, the question with a one-line task description in front. This
// text is the one from the model's documentation; it belongs to EMBEDDING_MODEL, so
// change the two together.
const QUESTION_PREFIX = 'Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: ';

/**
 * Turns a question into the vector that is compared with the chunk vectors. It uses
 * the same model as the chunks: vectors of two different models cannot be compared.
 */
export async function embedQuestion(question: string): Promise<number[]> {
  const [vector] = await embedTexts([QUESTION_PREFIX + question]);
  return vector;
}

/**
 * Turns texts into vectors with the embedding model. Returns one vector per text, in
 * the same order.
 */
export async function embedTexts(texts: string[]): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += BATCH_SIZE) {
    const batch = texts.slice(start, start + BATCH_SIZE);

    let embeddings: number[][];
    try {
      ({ embeddings } = await ollama.embed({ model: config.embeddingModel, input: batch }));
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new HttpError(
        503,
        'embedding_unavailable',
        `The embedding model "${config.embeddingModel}" did not answer (${reason}). Is Ollama running, and is the model pulled?`,
      );
    }

    // A vector of the wrong size cannot go into the vector(N) column, and would mean
    // every stored vector is compared against a different model's output.
    const wrongSize = embeddings.find((vector) => vector.length !== config.embeddingDim);
    if (embeddings.length !== batch.length || wrongSize) {
      throw new Error(
        `Embedding model "${config.embeddingModel}" returned ${embeddings.length} vectors of ` +
          `${wrongSize?.length ?? config.embeddingDim} dimensions for ${batch.length} texts; ` +
          `expected ${config.embeddingDim} dimensions. Check EMBEDDING_MODEL and EMBEDDING_DIM.`,
      );
    }
    vectors.push(...embeddings);
  }
  return vectors;
}
