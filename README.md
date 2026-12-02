# VaxTrail — Smart Vaccination Tracking

**Aenox Challenge #01: Ship Anything in 24 Hours | Solo Sprint**

## Live demo

**[Open VaxTrail on AWS Amplify](https://main.d2rnverp676jx0.amplifyapp.com/)**

Deployment URL provided by the project author. The hosted frontend and cloud backend functionality have not been independently verified.

## Problem and solution

Missed childhood vaccinations can leave children unprotected. VaxTrail helps parents keep track of upcoming doses and gives health workers a follow-up trail when a dose remains unconfirmed. The MVP combines a browser-based dashboard with an AWS serverless backend and an offline demonstration mode.

**A reminder and follow-up trail for childhood vaccination visits.** VaxTrail turns an official, editable dose schedule into a visible parent reminder and a health-worker follow-up when a dose is still unconfirmed.

> **Demo only:** the included child and contact details are fictional. Do not enter real children's health information. This prototype is not medical advice and is not connected to Pakistan's EPI or clinic records. A health worker must confirm the current, applicable schedule.

## What the demo shows

- Add a child profile using synthetic data and see the next vaccination milestone.
- Run an accelerated reminder workflow: parent reminder, due-date check, then health-worker escalation if still unconfirmed.
- Mark a dose recorded and see the timeline and completion count update.
- Open a printable vaccination record card stored in S3 in AWS mode.
- Inspect each workflow state in Step Functions and each notification event in DynamoDB.

## Architecture

```mermaid
flowchart LR
  Parent[Parent dashboard] -->|Sign in| Cognito[Amazon Cognito]
  Parent -->|HTTPS with JWT| API[API Gateway]
  API --> L[Lambda API]
  L --> D[(DynamoDB)]
  L --> S3[S3 card PDF]
  L --> SF[Step Functions]
  SF --> W[Lambda reminder worker]
  W --> D
  W --> SES[SES email, optional]
```

The workflow is **one execution per upcoming dose**, rather than one execution for the entire childhood schedule. A Standard Step Functions execution has a one-year maximum duration; the schedule has milestones through 15 months. A completed dose advances the child's next reminder. The accelerated demo uses short waits so judges can see all branches in under a minute.

## Pakistan schedule source

The starter milestone list is transcribed from the Government of Pakistan Federal Directorate of Immunization, *National Immunization Policy 2022*, Annexure I. It groups doses by visit age; it intentionally omits administration instructions. The FDI says its immunization schedule may be updated. Confirm the current schedule with a qualified health worker before using this beyond the demo.

- [Federal Directorate of Immunization schedule](https://www.epi.gov.pk/immunization-schedule/)
- [National Immunization Policy 2022 (PDF)](https://www.epi.gov.pk/wp-content/uploads/2023/01/NationalImmunizationPolicy2022-compressed.pdf)

## Security review and F01 fix

The AWS Well-Architected Review identified an API with no authentication or authorization. The previous list handler used an unscoped DynamoDB scan. The API now requires a Cognito JWT at API Gateway. Lambda uses the verified subject to store ownership, query the owner index, and enforce ownership on child-specific routes. Vaccination cards are stored in a private S3 bucket.

The demo uses two accounts and fictional records to show that each parent sees only their own children.

## Run locally

For the offline demo, leave `web/config.js` blank as supplied. From the repository root, run:

```sh
python -m http.server 8000 --directory web
```

Open `http://localhost:8000/`. To connect the local frontend to the AWS demo, use the deployed stack outputs in `web/config.js` and deploy the backend with `WebAppOrigin=http://localhost:8000`.

## Deploy the AWS demo

Use AWS CLI and SAM CLI with an authenticated AWS profile. Serve the contents of `web/` on HTTPS using a static host such as AWS Amplify Hosting. Get the host origin first, without a trailing slash.

```sh
sam build
sam deploy --guided --parameter-overrides WebAppOrigin=https://YOUR-HOST
```

For an existing F01 deployment, use its current stack name and region. Review the SAM change set before applying it.

Get `ApiUrl`, `ParentLoginUrl`, and `ParentAppClientId` from the CloudFormation stack outputs. Put them in `web/config.js` as `VAXTRAIL_API_URL`, `VAXTRAIL_LOGIN_URL`, and `VAXTRAIL_CLIENT_ID`, respectively, and publish the updated `web/` files to your HTTPS host. The S3 website URL output uses HTTP and is unsuitable for the hosted Cognito callback.

Open the HTTPS site and sign in using a demo account. Use fictional records and confirm that the dashboard loads, a record can be added, and a second account sees a separate list.

## Project files

- `template.yaml` — SAM infrastructure and API routes.
- `api/app.py` — child, dose, card, and demo API handlers.
- `api/worker.py` — Step Functions tasks, event logging, optional SES delivery, PDF card creation.
- `api/schedule.py` — the versioned schedule starter data.
- `statemachine/reminder.asl.json` — reminder → check → grace period → escalation workflow.
- `web/` — responsive parent/health-worker dashboard.
## Judge walkthrough

1. Start the local demo using the command above.
2. Add a fictional child profile and inspect upcoming milestones.
3. Run the reminder demo and inspect the follow-up trail.
4. Record a dose and open the printable card.

Use the Amplify link above for the hosted demo, or the localhost instructions as a fallback. Full cloud functionality requires a configured AWS backend.

Original development repository: [KashfaMuskan329/VaxTrail](https://github.com/KashfaMuskan329/VaxTrail).

