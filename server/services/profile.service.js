// Citizen profile: read and update (name, national ID, address). The email address is the sign-in
// identity and is not changed here.
import { ConflictError, NotFoundError, isDuplicateKey } from "../utils/errors.js";
import * as users from "../repositories/user.repository.js";

export function createProfileService() {
  return {
    async get(userId) {
      const u = await users.findCitizen(userId);
      if (!u) throw new NotFoundError();
      return {
        fullName: u.fullName, email: u.email, emailVerified: u.emailVerified, authProvider: u.authProvider,
        nationalId: u.nationalId, address: u.address ?? "",
      };
    },

    /** p: validated body (validations/user.validation.js). */
    async update(userId, p) {
      const found = await users.updateCitizen(userId, p).catch((err) => {
        throw isDuplicateKey(err) ? new ConflictError("national ID already registered") : err;
      });
      if (!found) throw new NotFoundError();
      return p;
    },
  };
}
