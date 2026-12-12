import unittest

from ci_context_runtime import (
    execute_context_card,
    fallback_cards,
    normalize_card,
    runtime_context,
)


class ContextRuntimeTest(unittest.TestCase):
    def test_four_context_directions_are_distinct(self):
        for direction in ("parts", "next", "established", "potential"):
            gesture = "context_" + direction
            card = fallback_cards({"gesture": gesture})[0]
            self.assertEqual(card["routing"]["capability"], gesture)
            self.assertEqual(card["routing"]["action"], "resolve_intent")

    def test_fallback_materializes_three_cards(self):
        cards = fallback_cards({"gesture": "swipe_left", "context": {}})
        self.assertEqual(len(cards), 3)
        self.assertTrue(any(c["context"]["state"] == "predicted" for c in cards))
        self.assertTrue(all(0 <= c["context"]["relevance"] <= 1 for c in cards))

    def test_predicted_card_is_explicit(self):
        card = normalize_card({"label": "Наступний крок", "context": {"state": "predicted"}})
        self.assertTrue(card["label"].startswith("Ймовірно:"))

    def test_fallback_context_newer_is_explicit(self):
        cards = fallback_cards({"gesture": "context_newer", "context": {}})
        self.assertEqual(cards[0]["routing"]["action"], "context_newer")
        self.assertEqual(cards[0]["context"]["state"], "predicted")

    def test_fallback_context_older_is_explicit(self):
        cards = fallback_cards({"gesture": "context_older", "context": {}})
        self.assertEqual(cards[0]["routing"]["action"], "context_older")
        self.assertEqual(cards[0]["context"]["state"], "past")

    def test_fallback_next_stage_is_explicit(self):
        cards = fallback_cards({"gesture": "next_stage", "context": {}})
        self.assertEqual(cards[0]["routing"]["action"], "next_stage")
        self.assertEqual(cards[0]["context"]["state"], "predicted")

    def test_fallback_previous_state_is_explicit(self):
        cards = fallback_cards({"gesture": "previous_state", "context": {}})
        self.assertEqual(cards[0]["routing"]["action"], "previous_state")
        self.assertEqual(cards[0]["context"]["state"], "past")

    def test_materialize_has_actual_current_card(self):
        cards = fallback_cards({"gesture": "materialize_context", "context": {}})
        self.assertEqual(cards[0]["context"]["state"], "actual")
        self.assertEqual(cards[0]["routing"]["capability"], "materialize_context")

    def test_verified_resource_context_is_preserved(self):
        payload = {
            "context": {"existing": True},
            "device_key_id": "ci-key-test",
            "verified_resources": {
                "contract": "ci-personal-resource-trust/v1",
                "passport_fresh": True,
                "trusted_resources": 6,
                "server_authoritative": True,
            },
            "source": "ci-android-overlay",
        }
        context = runtime_context(payload)
        self.assertEqual(context["device_key_id"], "ci-key-test")
        self.assertEqual(context["verified_resources"]["trusted_resources"], 6)
        self.assertTrue(context["verified_resources"]["server_authoritative"])
        self.assertEqual(context["source"], "ci-android-overlay")

    def test_web_input_keeps_card_and_respects_confirmation(self):
        for confirmation in (False, True):
            card = normalize_card({"id": "draft", "context": {"intent": "Доповнити опис"},
                                   "routing": {"action": "request_web_input"},
                                   "execution": {"requiresConfirmation": confirmation}})
            result, _ = execute_context_card({"card": card}, None, lambda r, _: r, lambda _: [])
            self.assertEqual(result["selected_card_id"], "draft")
            self.assertEqual(result["query"], "Доповнити опис")
            self.assertEqual(result["requires_confirmation"], confirmation)
            if confirmation:
                self.assertNotIn("projection", result)
            else:
                self.assertEqual(result["projection"]["input"], "text")

    def test_input_consumed_once_by_selected_operation(self):
        calls = []
        def resolve(text, state):
            calls.append((text, state["operation_id"]))
            return {"answer": "processed"}
        payload = {"operation_id": "ci-op-1", "card": {"id": "draft",
                   "context": {"intent": "describe"}, "routing": {"action": "request_web_input"}},
                   "web_return": {"operation_id": "ci-op-1", "user_input": "example"}}
        result, _ = execute_context_card(payload, resolve, None, lambda _: [])
        self.assertEqual(result["answer"], "processed")
        self.assertNotIn("projection", result)
        payload["web_return"]["operation_id"] = "ci-op-2"
        with self.assertRaises(ValueError):
            execute_context_card(payload, resolve, None, lambda _: [])
        self.assertEqual(calls, [("describe\nexample", "ci-op-1")])

    def test_action_evolves_to_next_cards(self):
        card = fallback_cards({"gesture": "tap", "context": {}})[0]

        def process_intent(intent, context):
            return {
                "action": "answer",
                "query": intent,
                "answer": "ok",
                "requires_confirmation": False,
            }

        def finalize(result, context):
            result["evidence"] = {"verified": True}
            return result

        def resolve(payload):
            return fallback_cards(payload)

        result, next_cards = execute_context_card(
            {"card": card, "context": {}}, process_intent, finalize, resolve
        )
        self.assertEqual(result["selected_card_id"], card["id"])
        self.assertEqual(len(next_cards), 3)


if __name__ == "__main__":
    unittest.main()
