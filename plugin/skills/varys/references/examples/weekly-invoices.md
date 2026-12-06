---
on: schedule
at: "09:00"
days: [mon]
timeout: 10m
tools:
  - user
---
File last week's invoices from the agency.

Find the emails from the agency that came in since the last run and have an invoice attached.
Save each invoice in the year's folder under Invoices, and add a row for it to the invoices
spreadsheet: the date, the invoice number and the amount. Use a connector or a command where
one does the job, and work on the screen only when nothing else can. Don't pay or reply to
anything.

It worked when each invoice is in the folder and has one row in the spreadsheet, none twice.
Then say in one sentence how many you filed and their total. If there were none, reply with
`ok: false` and say nothing.
