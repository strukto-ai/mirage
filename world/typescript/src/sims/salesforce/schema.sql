CREATE TABLE "SalesforceAccount" (
  "tenant" TEXT NOT NULL,
  "Id" TEXT NOT NULL,
  "Name" TEXT NOT NULL,
  "Industry" TEXT,
  "Phone" TEXT,
  "Website" TEXT,
  "Type" TEXT,
  "BillingCity" TEXT,
  "BillingState" TEXT,
  "BillingCountry" TEXT,
  "AnnualRevenue" REAL,
  "NumberOfEmployees" INTEGER,
  "OwnerId" TEXT,
  "Description" TEXT,
  "CreatedDate" TEXT NOT NULL DEFAULT '',
  "LastModifiedDate" TEXT NOT NULL DEFAULT '',
  "custom" TEXT NOT NULL DEFAULT '{}',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "Id")
);

CREATE TABLE "SalesforceContact" (
  "tenant" TEXT NOT NULL,
  "Id" TEXT NOT NULL,
  "LastName" TEXT NOT NULL,
  "FirstName" TEXT,
  "AccountId" TEXT,
  "Email" TEXT,
  "Phone" TEXT,
  "Title" TEXT,
  "Department" TEXT,
  "MailingCity" TEXT,
  "OwnerId" TEXT,
  "Description" TEXT,
  "CreatedDate" TEXT NOT NULL DEFAULT '',
  "LastModifiedDate" TEXT NOT NULL DEFAULT '',
  "custom" TEXT NOT NULL DEFAULT '{}',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "Id")
);

CREATE TABLE "SalesforceLead" (
  "tenant" TEXT NOT NULL,
  "Id" TEXT NOT NULL,
  "LastName" TEXT NOT NULL,
  "FirstName" TEXT,
  "Company" TEXT NOT NULL,
  "Email" TEXT,
  "Phone" TEXT,
  "Title" TEXT,
  "Status" TEXT NOT NULL DEFAULT 'Open - Not Contacted',
  "LeadSource" TEXT,
  "OwnerId" TEXT,
  "Description" TEXT,
  "CreatedDate" TEXT NOT NULL DEFAULT '',
  "LastModifiedDate" TEXT NOT NULL DEFAULT '',
  "custom" TEXT NOT NULL DEFAULT '{}',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "Id")
);

CREATE TABLE "SalesforceOpportunity" (
  "tenant" TEXT NOT NULL,
  "Id" TEXT NOT NULL,
  "Name" TEXT NOT NULL,
  "AccountId" TEXT,
  "StageName" TEXT NOT NULL,
  "CloseDate" TEXT NOT NULL,
  "Amount" REAL,
  "Probability" REAL,
  "Type" TEXT,
  "NextStep" TEXT,
  "OwnerId" TEXT,
  "Description" TEXT,
  "CreatedDate" TEXT NOT NULL DEFAULT '',
  "LastModifiedDate" TEXT NOT NULL DEFAULT '',
  "custom" TEXT NOT NULL DEFAULT '{}',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "Id")
);

CREATE TABLE "SalesforceCase" (
  "tenant" TEXT NOT NULL,
  "Id" TEXT NOT NULL,
  "Subject" TEXT,
  "AccountId" TEXT,
  "ContactId" TEXT,
  "Status" TEXT NOT NULL DEFAULT 'New',
  "Origin" TEXT,
  "Priority" TEXT NOT NULL DEFAULT 'Medium',
  "Type" TEXT,
  "CaseNumber" TEXT,
  "OwnerId" TEXT,
  "Description" TEXT,
  "CreatedDate" TEXT NOT NULL DEFAULT '',
  "LastModifiedDate" TEXT NOT NULL DEFAULT '',
  "custom" TEXT NOT NULL DEFAULT '{}',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "Id")
);

CREATE TABLE "SalesforceTask" (
  "tenant" TEXT NOT NULL,
  "Id" TEXT NOT NULL,
  "Subject" TEXT,
  "WhatId" TEXT,
  "WhoId" TEXT,
  "Status" TEXT NOT NULL DEFAULT 'Not Started',
  "Priority" TEXT NOT NULL DEFAULT 'Normal',
  "ActivityDate" TEXT,
  "OwnerId" TEXT,
  "Description" TEXT,
  "CreatedDate" TEXT NOT NULL DEFAULT '',
  "LastModifiedDate" TEXT NOT NULL DEFAULT '',
  "custom" TEXT NOT NULL DEFAULT '{}',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "Id")
);
