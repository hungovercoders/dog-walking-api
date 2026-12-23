Feature: Removing a client leaves nothing that identifies them
  As a dog walker
  I want a removed client to be gone from every table
  So that I can honour a request for erasure by removing them

  The promise is the spec's (clients ADR-002); this checks this
  implementation's own storage, which the contract cannot see.

  Scenario: No table keeps a removed client's details
    Given the walker "walker-anna" is signed in
    And the walker has a client with recognisable details and a dog with recognisable details
    And that dog has been on a completed walk, a cancelled walk and a rescheduled one, with recognisable notes
    And every event of those walks is in the walk history
    When the client is removed via deleteClient
    Then the response status is 204
    And no row of any table contains any of those details
    And the walk history still has those walks

  Scenario: No table keeps a walker who closed their account
    Given the walker "walker-anna" is signed in
    And the walker has a client with recognisable details and a dog with recognisable details
    And that dog has been on a completed walk, a cancelled walk and a rescheduled one, with recognisable notes
    When the account is closed via closeAccount
    Then the response status is 204
    And no row of any table contains any of those details
    And the walk history carries no row for the walker
    And the only trace of the walker is the note that their account was closed
