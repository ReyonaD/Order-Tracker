import { FormEvent, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../api/client";
import { useAuth } from "../../auth/AuthContext";
import { AdminUser, Role } from "../../types";

export default function UsersAdmin() {
  const qc = useQueryClient();
  const { user: me } = useAuth();
  const { data } = useQuery({ queryKey: ["users"], queryFn: () => api.get<{ users: AdminUser[] }>("/users") });
  const { data: rolesData } = useQuery({ queryKey: ["roles"], queryFn: () => api.get<{ roles: string[] }>("/config/roles") });
  const ROLES: Role[] = rolesData?.roles ?? ["ADMIN"];

  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<Role>("DESIGNER");
  const [canViewReports, setCanViewReports] = useState(false);
  const [canViewSheets, setCanViewSheets] = useState(false);
  const [canViewStaff, setCanViewStaff] = useState(false);
  const [canViewEmbroidery, setCanViewEmbroidery] = useState(false);
  const [canViewFinance, setCanViewFinance] = useState(false);
  const [canManageStock, setCanManageStock] = useState(false);
  const [canDispatch, setCanDispatch] = useState(false);
  const [error, setError] = useState("");

  const invalidate = () => qc.invalidateQueries({ queryKey: ["users"] });

  const create = useMutation({
    mutationFn: (financePassword?: string) => api.post("/users", { email, name, password, role, canViewReports, canViewSheets, canViewStaff, canViewEmbroidery, canViewFinance, canManageStock, canDispatch, financePassword }),
    onSuccess: () => {
      setEmail(""); setName(""); setPassword(""); setRole("DESIGNER"); setCanViewReports(false); setCanViewSheets(false); setCanViewStaff(false); setCanViewEmbroidery(false); setCanViewFinance(false); setCanManageStock(false); setError("");
      invalidate();
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Failed"),
  });

  const patch = useMutation({
    mutationFn: (v: { id: string; data: Record<string, unknown> }) => api.patch(`/users/${v.id}`, v.data),
    onSuccess: invalidate,
    onError: (e) => alert(e instanceof Error ? e.message : "Failed"),
  });

  const del = useMutation({
    mutationFn: (id: string) => api.del(`/users/${id}`),
    onSuccess: invalidate,
    onError: (e) => alert(e instanceof Error ? e.message : "Failed"),
  });

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    let fp: string | undefined;
    if (canViewFinance) { const p = prompt("Finance access password (required to grant Finance):"); if (p === null) return; fp = p; }
    create.mutate(fp);
  };
  // Toggle a user's Finance flag; enabling it prompts for the password.
  const toggleFinance = (id: string, on: boolean) => {
    if (on) { const p = prompt("Finance access password (required to grant Finance):"); if (p === null) return; patch.mutate({ id, data: { canViewFinance: true, financePassword: p } }); }
    else patch.mutate({ id, data: { canViewFinance: false } });
  };

  const removeUser = (u: AdminUser) => {
    if (confirm(`Delete ${u.name} (${u.email})? This cannot be undone.`)) del.mutate(u.id);
  };

  const resetPassword = (u: AdminUser) => {
    const pw = prompt(`New password for ${u.name} (min 6 chars):`);
    if (pw && pw.length >= 6) patch.mutate({ id: u.id, data: { password: pw } });
    else if (pw) alert("Password must be at least 6 characters");
  };

  return (
    <div className="admin-section">
      <form className="admin-form" onSubmit={onSubmit}>
        <h3>Add user</h3>
        <div className="admin-form-row">
          <input placeholder="Email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
          <input placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} required />
          <input placeholder="Password (min 6)" type="text" value={password} onChange={(e) => setPassword(e.target.value)} required />
          <select value={role} onChange={(e) => setRole(e.target.value as Role)}>
            {ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
          </select>
          <label className="inline-check" title="Grant access to the Reports tab">
            <input type="checkbox" checked={canViewReports} onChange={(e) => setCanViewReports(e.target.checked)} /> Reports
          </label>
          <label className="inline-check" title="Grant access to the Sheets tab">
            <input type="checkbox" checked={canViewSheets} onChange={(e) => setCanViewSheets(e.target.checked)} /> Sheets
          </label>
          <label className="inline-check" title="Grant access to the Staff tab">
            <input type="checkbox" checked={canViewStaff} onChange={(e) => setCanViewStaff(e.target.checked)} /> Staff
          </label>
          <label className="inline-check" title="Grant access to the Etsy side: Embroidery, Custom DTF, Laser and Apparel">
            <input type="checkbox" checked={canViewEmbroidery} onChange={(e) => setCanViewEmbroidery(e.target.checked)} /> Etsy
          </label>
          <label className="inline-check" title="May receive stock, transfer, reverse and edit products">
            <input type="checkbox" checked={canManageStock} onChange={(e) => setCanManageStock(e.target.checked)} /> Stock
          </label>
          <label className="inline-check" title="Dispatch screen: every print center's load">
            <input type="checkbox" checked={canDispatch} onChange={(e) => setCanDispatch(e.target.checked)} /> Dispatch
          </label>
          <label className="inline-check" title="Grant access to the Finance tab">
            <input type="checkbox" checked={canViewFinance} onChange={(e) => setCanViewFinance(e.target.checked)} /> Finance
          </label>
          <button type="submit" disabled={create.isPending}>Add</button>
        </div>
        {error && <div className="login-error">{error}</div>}
      </form>

      <table className="admin-table">
        <thead>
          <tr><th>Name</th><th>Email</th><th>Role</th><th>Active</th><th>Reports</th><th>Sheets</th><th>Staff</th><th>Etsy</th><th>Stock</th><th>Dispatch</th><th>Finance</th><th>Actions</th></tr>
        </thead>
        <tbody>
          {(data?.users ?? []).map((u) => (
            <tr key={u.id} className={u.active ? "" : "row-inactive"}>
              <td>{u.name}</td>
              <td>{u.email}</td>
              <td>
                <select value={u.role} onChange={(e) => patch.mutate({ id: u.id, data: { role: e.target.value } })}>
                  {ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
                </select>
              </td>
              <td>
                <input type="checkbox" checked={u.active} onChange={(e) => patch.mutate({ id: u.id, data: { active: e.target.checked } })} />
              </td>
              <td>
                <input type="checkbox" checked={u.canViewReports} title="Reports tab access"
                  onChange={(e) => patch.mutate({ id: u.id, data: { canViewReports: e.target.checked } })} />
              </td>
              <td>
                <input type="checkbox" checked={u.canViewSheets} title="Sheets tab access"
                  onChange={(e) => patch.mutate({ id: u.id, data: { canViewSheets: e.target.checked } })} />
              </td>
              <td>
                <input type="checkbox" checked={u.canViewStaff} title="Staff tab access"
                  onChange={(e) => patch.mutate({ id: u.id, data: { canViewStaff: e.target.checked } })} />
              </td>
              <td>
                <input type="checkbox" checked={u.canViewEmbroidery} title="Etsy access (Embroidery, Custom DTF, Laser, Apparel)"
                  onChange={(e) => patch.mutate({ id: u.id, data: { canViewEmbroidery: e.target.checked } })} />
              </td>
              <td>
                <input type="checkbox" checked={u.canManageStock} title="Stock management: receive, transfer, reverse, products"
                  onChange={(e) => patch.mutate({ id: u.id, data: { canManageStock: e.target.checked } })} />
              </td>
              <td>
                <input type="checkbox" checked={u.canDispatch} title="Dispatch screen: every print center's load"
                  onChange={(e) => patch.mutate({ id: u.id, data: { canDispatch: e.target.checked } })} />
              </td>
              <td>
                <input type="checkbox" checked={u.canViewFinance} title="Finance tab access (password-protected)"
                  onChange={(e) => toggleFinance(u.id, e.target.checked)} />
              </td>
              <td>
                <button className="link-btn" onClick={() => resetPassword(u)}>Reset password</button>
                {u.id !== me?.id && (
                  <button className="link-btn danger" onClick={() => removeUser(u)} disabled={del.isPending}>Delete</button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
