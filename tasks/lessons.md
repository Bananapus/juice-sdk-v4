# Lessons

- A pre-sign reviewer verifies technical details from the signed request and verified contracts. Ask users about the outcome they expect. A deployment should not require them to identify the wallet transport or relayer.

Treat an unanswered network fee simulation as an unknown outcome. Keep the payment unsent and retryable. Reserve a predicted failure for a reported revert or an identified cause such as insufficient funds. The funding flow test covers the recovered request.
