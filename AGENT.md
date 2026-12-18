# Project review

When opening a new local project from GitHub, scan the repository and analyze its files before starting work. Review the documentation, directory structure, configuration, source code, and tests to understand what the project does, how it works, and which conventions it follows.

# Device testing

Always use dummy or simulated devices for testing. Never use the user's actual devices, including routers and extenders, unless the user explicitly authorizes the specific test on those devices.

# Update workflow

1. Assign a category to every update, such as `feature`, `fix`, or `docs`. Create a dedicated branch before making changes and use the category as the branch prefix.
2. Run the relevant tests and checks on the branch. Fix failures and rerun the checks before proposing a merge.
3. Share the test results with the user and ask for explicit permission to merge. Merge only after the checks pass and the user approves.
