"""Count the same synthetic prompt pairs locally, without model inference."""
import json
import sys
from importlib.util import find_spec

from google.genai import local_tokenizer

cases = json.load(sys.stdin)
counts = {}
for model in ("gemini-2.5-flash", "gemini-3.5-flash"):
    if model == "gemini-3.5-flash" and find_spec("transformers") is None:
        print(f"Skipping {model}: install google-genai[local-tokenizer-transformers]", file=sys.stderr)
        continue
    tokenizer = local_tokenizer.LocalTokenizer(model_name=model)
    counts[model] = [
        [tokenizer.count_tokens(text).total_tokens for text in pair] for pair in cases
    ]
print(json.dumps(counts))
