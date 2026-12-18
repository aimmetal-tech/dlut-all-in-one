import asyncio
import os
from importlib import import_module
from pathlib import Path

import numpy as np

from .routing import Intent, intent_input


class IntentEncoder:
    def __init__(self, directory: Path):
        runtime = import_module("onnxruntime")
        tokenizer = import_module("tokenizers")
        options = runtime.SessionOptions()
        options.intra_op_num_threads = 1
        self.session = runtime.InferenceSession(
            str(directory / "encoder.onnx"), sess_options=options, providers=["CPUExecutionProvider"]
        )
        self.inputs = [item.name for item in self.session.get_inputs()]
        self.tokenizer = tokenizer.Tokenizer.from_file(str(directory / "tokenizer.json"))

    def features(self, question, history):
        payload = intent_input(question, history)
        context = " ".join([payload["previousIntent"] or "", *payload["sources"]]).strip()
        encoded = self.tokenizer.encode(question, context or None)
        if len(encoded.ids) > 512:
            return None
        inputs = {
            "input_ids": encoded.ids,
            "attention_mask": encoded.attention_mask,
            "token_type_ids": encoded.type_ids,
        }
        vector = self.session.run(
            None, {name: np.asarray([inputs[name]], dtype=np.int64) for name in self.inputs}
        )[0][0, 0]
        return np.r_[vector / np.linalg.norm(vector), 1.0]


class LocalIntentClassifier:
    def __init__(self, directory: Path):
        self.encoder = IntentEncoder(directory)
        with np.load(directory / "linear.npz", allow_pickle=False) as data:
            self.weights = data["weights"]
            self.margin = float(data["margin"].item())
            self.labels = tuple(Intent(value) for value in data["labels"].tolist())

    @classmethod
    def from_env(cls):
        path = os.getenv("LLM_ROUTER_LOCAL_DIR", "").strip()
        return cls(Path(path)) if path else None

    def predict(self, question, history):
        features = self.encoder.features(question, history)
        if features is None:
            return Intent.CLARIFY
        scores = features @ self.weights
        best, second = np.argsort(-scores)[:2]
        if scores[best] - scores[second] < self.margin:
            return Intent.CLARIFY
        return self.labels[best]

    async def classify(self, question, history, *, metrics=None):
        return await asyncio.to_thread(self.predict, question, history)
