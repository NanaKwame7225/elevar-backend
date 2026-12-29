# Elevar Academy Platform Upgrade — Integration Notes

## What this branch adds

- A public academy landing page at `index.html`; the existing student portal is preserved at `student-portal.html`.
- A manager-only enquiry desk at `enquiries.html`, linked from the Manager Portal.
- Public website enquiry capture stored in MongoDB.
- Manager-editable SMS response templates and an opt-in automatic reply switch. Auto-replies are OFF by default.
- A manager operations workspace at `operations.html` for lesson scheduling, attendance, fee records and summary reporting.
- Backend APIs and MongoDB models for enquiries, lesson sessions, attendance and fee/payment records.

## Deployment blocker

The Render service `elevar-backend` was found suspended for billing. Restore the service in Render before expecting API endpoints or the enquiry form to work. The branch is intentionally separate from `main`; review and merge only after validation.

## Render environment

Existing variables detected by name on the Render service include `MONGO_URI`, `JWT_SECRET`, `JWT_CURRENT_SECRET`, `MNOTIFY_API_KEY`, `MNOTIFY_SENDER_ID` and storage credentials.

Add a strong, private `ENQUIRY_WEBHOOK_SECRET` value in Render. Do not commit the real secret to GitHub. The sample value in `.env.example` is only a placeholder.

## mNotify number supplied for inbound routing

The academy has supplied `0557023768` as its mNotify number. Treat this as the provider-side number to be associated with Elevar inbound messaging/voice routing; it is not an SMS sender ID and must not be placed in `MNOTIFY_SENDER_ID`. The existing `MNOTIFY_SENDER_ID` remains the approved alphanumeric sender name used for outbound SMS. The mNotify account must confirm that `0557023768` is active for inbound SMS and/or voice/IVR, and configure the callback/routing to the deployed Elevar service before this channel can be marked live.

## Inbound SMS assistant

The backend exposes:

`POST /api/enquiries/webhooks/sms`

Expected JSON body:

```json
{ "from": "0240000000", "message": "How much are piano lessons?", "messageId": "provider-message-id" }
```

The provider must send the shared secret in the `x-elevar-webhook-secret` header. Configure the SMS provider's inbound-message callback to this URL and map its sender, message body and message ID fields to the JSON fields above. Confirm the provider supports inbound SMS forwarding and custom headers before enabling it. If its webhook format differs, add a small provider adapter rather than weakening webhook authentication.

Manager-approved response templates are editable in Enquiry Desk. Automatic replies only send when the manager has enabled them and a keyword rule matches. Unmatched messages are stored for human follow-up.

## Calls and voice receptionist

The public contact numbers displayed on the website are `+233 25 638 9149` and `+233 59 165 8484`. Publishing a number does not route its carrier calls into the application. A voice receptionist requires the numbers to be hosted by, ported to, or call-forwarded to a voice/IVR provider that can call a secure callback URL. mNotify's BMS documentation describes inbound IVR and callback actions, but the academy account's number-hosting entitlement and callback payload must be confirmed with mNotify before a live call flow is enabled.

mNotify documentation: https://developer.bms.africa/

Do not claim calls are being answered by an AI until the provider has configured the number routing, the webhook has been validated, and test calls have passed. Keep a human handoff option.

## Fees and payments

The operations workspace supports fee ledgers, payment recording, balances, payment method and transaction references. It does not charge cards or initiate Mobile Money transactions. Online payment collection requires the academy to choose a gateway (for example, a Ghana-supported provider), create merchant credentials and configure verified payment webhooks. Never store card details in this application.

## Final go-live checklist

1. Restore Render billing and deploy the backend branch after review.
2. Set `ENQUIRY_WEBHOOK_SECRET` in Render.
3. Confirm Mnotify inbound SMS callback support and test signed inbound SMS.
4. Confirm mNotify voice/IVR number hosting or forwarding for the two contact numbers.
5. Choose and configure a payment gateway if online checkout is required.
6. Test manager, trainer and student access; schedule, attendance, fees, enquiry inbox and reporting.
