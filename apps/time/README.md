<img src="assets/icon-128.png" width="64" align="right" alt="">

# Delivery Hub Time

Charged time for Jira Cloud. A Forge app that adds a **Time tracking (charged)** custom field type to Jira. Each field records:

- original estimate, time spent and remaining estimate, as Jira's own time tracking does;
- **charged time** for every worklog: the time billed to the customer, which can differ from the time worked.

You can add as many fields as you need to an issue (for example *Dev Time* and *QA Time*). Every value is searchable in JQL:

```
"Dev Time.ChargedSeconds" > 3600
"Dev Time.TimeSpentSeconds" > 0 AND "Dev Time.RemainingEstimateSeconds" = 0
```

The issue's Activity section gets a **Worklogs (charged)** tab. It lists worked vs charged time, lets you edit and delete worklogs, and exports them to CSV.

Each field context has its own hours per day and days per week. Jira admins set them in the field's context configuration, or in the **Settings** tab of the **Delivery Hub Time** page. That tab also lists **app managers**: users and Jira groups who get the same rights over these settings (and the managers list) as a Jira admin. With nobody listed, only Jira admins can change them.

- [Privacy policy](PRIVACY.md)
- [Terms of service](TERMS.md)
- Support: [open an issue](https://github.com/corpusculus/delivery-hub/issues)

## Development

```
npm install
npm test                                     # unit tests
npm run deploy -- --non-interactive                  # installs the locked packages, deploys to development
npm run deploy:prod -- --non-interactive             # same, after the tests, to production
forge install --non-interactive --site <site>.atlassian.net --product jira -e development
```

Design and plan: [docs/plans](docs/plans).
