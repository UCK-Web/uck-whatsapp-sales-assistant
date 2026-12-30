// Rev09 local adapter. Run one JSON request per process. Never expose this as a public endpoint.
using System;
using System.Collections.Generic;
using System.Data;
using System.Data.SqlClient;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using AutoCount.Authentication;
using AutoCount.Data;
using AutoCount.Invoicing.Sales.Invoice;
using AutoCount.Report;

public class ProductKey {
    public string itemCode { get; set; }
    public string unit { get; set; }
    public string location { get; set; }
}

public class OrderLine : ProductKey {
    public string quantity { get; set; }
    public string unitPrice { get; set; }
    public string discount { get; set; }
    public string taxCode { get; set; }
}

public sealed class SessionLogin {
    public string user { get; set; }
    public string password { get; set; }
}

public class Request : ProductKey {
    public SessionLogin sdkCredentials { get; set; }
    public string operation { get; set; }
    public string category { get; set; }
    public int offset { get; set; }
    public ProductKey[] keys { get; set; }
    public string phone { get; set; }
    public string debtorCode { get; set; }
    public string currency { get; set; }
    public string documentDate { get; set; }
    public bool confirmed { get; set; }
    public OrderLine[] lines { get; set; }
    public string docKey { get; set; }
    public string docNo { get; set; }
}

internal sealed class Rejected : Exception {
    public Rejected(string code) : base(code) {}
}

internal static class Bridge {
    const string Server = @"(local)\A2006";
    const string Database = "ABC_TESTING";
    const string Company = "TESTING COMPANY";
    const string TestBook = "6F188D87-C0C8-4874-B79F-90FEAC68DB43";
    static readonly CultureInfo Invariant = CultureInfo.InvariantCulture;
    static readonly string Sdk = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                                              "AutoCount", "Accounting 2.2");
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = Int32.MaxValue };
    static string failure = "INVALID_REQUEST";
    static bool Present(string s) { return !String.IsNullOrWhiteSpace(s); }
    static void Need(bool ok, string code) { if (!ok) throw new Rejected(code); }
    static string Setting(string name) {
        string result = Environment.GetEnvironmentVariable("WA_AC_" + name);
        Need(Present(result), "MISSING_CONFIGURATION");
        return result;
    }
    static SessionLogin ReadLogin(Request r) {
        if (Environment.GetEnvironmentVariable("WA_AC_SESSION") == "1") {
            var login = r.sdkCredentials;
            r.sdkCredentials = null;
            // A missing property and a deliberately supplied empty password differ.
            Need(login != null && Present(login.user) && login.password != null &&
                 !login.user.Contains("\0") && !login.password.Contains("\0"), "MISSING_CONFIGURATION");
            return login;
        }
        Need(r.sdkCredentials == null, "MISSING_CONFIGURATION");
        return new SessionLogin { user = Setting("USER"), password = Setting("PASSWORD") };
    }
    static string Text(DataRow row, string column) { return Convert.ToString(row[column], Invariant); }
    static string Amount(object value) {
        return value == null || value == DBNull.Value ? null : Convert.ToDecimal(value, Invariant).ToString(Invariant);
    }
    static decimal ExactDecimal(string s) {
        decimal result;
        Need(Present(s) && Regex.IsMatch(s, @"\A[0-9]+(?:\.[0-9]+)?\z"), "INVALID_DECIMAL");
        Need(Decimal.TryParse(s, NumberStyles.AllowDecimalPoint, Invariant, out result), "INVALID_DECIMAL");
        var parts = s.Split('.');
        string a = parts[0].TrimStart('0');
        string b = parts.Length == 2 ? parts[1].TrimEnd('0') : "";
        Need(result.ToString("0.############################", Invariant) ==
            ((a == "" ? "0" : a) + (b == "" ? "" : "." + b)), "DECIMAL_PRECISION_LOSS");
        return result;
    }
    // Follow the practice project's Malaysian local-number convention. Do not match suffixes.
    static string Phone(string raw) {
        string n = Regex.Replace(raw ?? "", @"[\s().-]", "");
        if (n.StartsWith("+")) n = n.Substring(1);
        else if (n.StartsWith("00")) n = n.Substring(2);
        else if (n.StartsWith("0")) n = "60" + n.Substring(1);
        return Regex.IsMatch(n, @"\A[1-9][0-9]{6,14}\z") ? n : "";
    }
    static string ResolveDebtor(DataTable rows, string phone) {
        string canonical = Phone(phone);
        Need(canonical.Length > 0, "INVALID_PHONE");
        string[] fields = { "Mobile", "Phone1", "Phone2" };
        var matches = rows.AsEnumerable().Where(r => fields.Any(k => Phone(Text(r, k)) == canonical)).ToList();
        Need(matches.Count != 0, "NO_MATCHING_DEBTOR");
        Need(matches.Count == 1, "AMBIGUOUS_DEBTOR");
        var row = matches[0];
        Need(Text(row, "IsActive") == "T" && Present(Text(row,"AccNo")), "INACTIVE_DEBTOR");
        return Text(row, "AccNo");
    }
    // Only fixed, parameterized SELECT statements below use the local Windows account.
    // The SDK's invoice path always uses its own authorized session and bound test book.
    sealed class Reader {
        readonly SqlConnection connection;
        readonly DBSetting db;
        public Reader(SqlConnection value) { connection = value; }
        public Reader(DBSetting value) { db = value; }
        public DataTable GetDataTable(string sql, bool schema, params object[] args) {
            if (db != null) return db.GetDataTable(sql, schema, args);
            using (var cmd = new SqlCommand(sql, connection)) {
                foreach (var a in args) cmd.Parameters.Add((SqlParameter)a);
                using (var result = cmd.ExecuteReader()) {
                    var table = new DataTable();
                    table.Load(result);
                    return table;
                }
            }
        }
        public DataRow GetFirstDataRow(string sql, params object[] args) {
            var table = GetDataTable(sql, false, args);
            return table.Rows.Count == 0 ? null : table.Rows[0];
        }
    }
    static string Match(Reader db, string phone) {
        var table = db.GetDataTable("SELECT AccNo, IsActive, Mobile, Phone1, Phone2 FROM dbo.Debtor",
                                    false, new object[0]);
        return ResolveDebtor(table, phone);
    }
    static void CheckBook(Reader db, bool sdk) {
        var p = db.GetDataTable("SELECT DB_NAME() AS BookName, CompanyName FROM dbo.Profile", false);
        Need(p.Rows.Count == 1 && Text(p.Rows[0],"BookName") == Database &&
             Text(p.Rows[0],"CompanyName").Trim() == Company, "TEST_BOOK_REQUIRED");
        var r = db.GetFirstDataRow("SELECT CONVERT(varchar(36), service_broker_guid) AS BookId " +
            "FROM sys.databases WHERE name = DB_NAME()", new object[0]);
        Need(r != null && String.Equals(TestBook, Text(r, "BookId"),
                                        StringComparison.OrdinalIgnoreCase), "ACCOUNT_BOOK_MISMATCH");
        if (sdk && Environment.GetEnvironmentVariable("WA_AC_SESSION") != "1")
            Need(String.Equals(Setting("BOOK_ID"), TestBook, StringComparison.OrdinalIgnoreCase),
                 "ACCOUNT_BOOK_MISMATCH");
    }
    static void Require(UserSession user, params string[] rights) {
        foreach (string right in rights) Need(user.AccessRight.IsAccessible(right), "ACCESS_DENIED");
    }

    const string SalesItems = @"
        FROM dbo.Item i JOIN dbo.ItemUOM u ON i.ItemCode=u.ItemCode
        WHERE i.IsActive='T' AND i.IsSalesItem='T' ";
    const string SelectItem = "SELECT i.ItemCode, u.UOM, i.Description, i.ItemGroup, u.Price" + SalesItems;
    static object Categories(Reader db) {
        // One item may have multiple selling units. Count each item code only once per group.
        var rows = db.GetDataTable("SELECT i.ItemGroup, COUNT(DISTINCT i.ItemCode) AS itemCount" +
            SalesItems + @" AND i.ItemGroup IS NOT NULL AND i.ItemGroup <> ''
            GROUP BY i.ItemGroup ORDER BY i.ItemGroup", false);
        return new {
            categories = rows.AsEnumerable().Where(r => Present(Text(r, "ItemGroup")))
                .Select(r => new { ItemGroup = Text(r, "ItemGroup"), itemCount = r.Field<int>("itemCount") })
                .ToArray()
        };
    }
    static Dictionary<string,object> Product(DataRow r) {
        return new Dictionary<string,object> {
            { "itemCode", Text(r, "ItemCode") }, { "unit", Text(r, "UOM") },
            { "description", Text(r, "Description") }, { "category", Text(r, "ItemGroup") },
            { "unitPrice", Amount(r["Price"]) }, { "priceSource", "ItemUOM.Price" }
        };
    }
    static object Catalogue(Reader db, Request request) {
        const int page = 50;
        Need(Present(request.category) && request.offset >= 0 && request.offset <= Int32.MaxValue-page,
             "INVALID_CATALOGUE_PAGE");
        var rows = db.GetDataTable(SelectItem + @" AND i.ItemGroup=@category ORDER BY i.ItemCode, u.UOM
            OFFSET @skip ROWS FETCH NEXT @take ROWS ONLY", false,
            new SqlParameter("@category", request.category), new SqlParameter("@skip", request.offset),
            new SqlParameter("@take", page + 1));
        return new {
            records = rows.AsEnumerable().Take(page).Select(Product).ToArray(),
            nextOffset = rows.Rows.Count > page ? (int?)(request.offset + page) : null
        };
    }
    static void CheckKey(ProductKey key) {
        Need(key != null && Present(key.itemCode) && Present(key.unit) && Present(key.location),
            "EXACT_PRODUCT_KEY_REQUIRED");
    }
    static Dictionary<string,object> Stock(Reader db, ProductKey key) {
        CheckKey(key);
        var row = db.GetFirstDataRow(@"SELECT l.Location,
            (SELECT SUM(b.BalQty) FROM dbo.ItemBatchBalQty b WHERE b.ItemCode=@item
             AND b.UOM=@unit AND b.Location=l.Location) AS OnHand
            FROM dbo.Location l WHERE l.Location=@location AND l.IsActive='T'",
            new SqlParameter("@item", key.itemCode), new SqlParameter("@unit", key.unit),
            new SqlParameter("@location", key.location));
        Need(row != null && Text(row,"Location") == key.location, "LOCATION_NOT_RESOLVED");
        return new Dictionary<string,object> {
            { "itemCode",key.itemCode }, { "unit",key.unit }, { "location",key.location },
            { "asOf", DateTime.UtcNow.ToString("o", Invariant) },
            { "onHand", Amount(row["OnHand"]) }, { "available", null }
        };
    }
    static object Products(Reader db, ProductKey[] keys, bool stockOnly) {
        Need(keys != null && keys.Length > 0, "EXACT_PRODUCT_KEY_REQUIRED");
        var records = new List<Dictionary<string,object>>();
        foreach (var key in keys) {
            CheckKey(key);
            var row = db.GetFirstDataRow(SelectItem + " AND i.ItemCode=@item AND u.UOM=@unit",
                new SqlParameter("@item",key.itemCode), new SqlParameter("@unit",key.unit));
            if (row == null || Text(row,"ItemCode") != key.itemCode || Text(row,"UOM") != key.unit) continue;
            var record = Stock(db, key);
            if (stockOnly) return record;
            foreach (var field in Product(row)) record[field.Key] = field.Value;
            records.Add(record);
        }
        Need(!stockOnly, "PRODUCT_NOT_RESOLVED");
        return new { records = records };
    }

    static void ValidateBasket(Request r) {
        Need(Phone(r.phone).Length > 0 && r.lines != null && r.lines.Length > 0, "INCOMPLETE_ORDER");
        foreach (var line in r.lines) {
            CheckKey(line);
            Need(ExactDecimal(line.quantity) > 0, "INVALID_LINE_VALUES");
        }
    }
    static void ValidateOrder(Request r) {
        Need(r.confirmed, "CONFIRMATION_REQUIRED");
        ValidateBasket(r);
        DateTime date;
        Need(DateTime.TryParseExact(r.documentDate, "yyyy-MM-dd", Invariant, DateTimeStyles.None, out date)
            && Present(r.currency) && Present(r.debtorCode), "INCOMPLETE_ORDER");
        foreach (var line in r.lines) Need(ExactDecimal(line.unitPrice) >= 0, "INVALID_LINE_VALUES");
    }
    static OrderLine[] ReadLines(DataTable table, OrderLine[] requested, bool compareTerms, string code) {
        var rows = table.Select("", "Seq", DataViewRowState.CurrentRows);
        Need(rows.Length == requested.Length, code);
        var result = new OrderLine[rows.Length];
        for (int i = 0; i < rows.Length; ++i) {
            var row = rows[i];
            var actual = new OrderLine {
                itemCode = Text(row,"ItemCode"), unit = Text(row,"UOM"), location = Text(row,"Location"),
                quantity = Amount(row["Qty"]), unitPrice = Amount(row["UnitPrice"]),
                discount = Text(row,"Discount"), taxCode = Text(row,"TaxCode")
            };
            var line = requested[i];
            Need(actual.itemCode == line.itemCode && actual.unit == line.unit && actual.location == line.location &&
                 Present(actual.quantity) && ExactDecimal(actual.quantity) == ExactDecimal(line.quantity) &&
                 Present(actual.unitPrice) && ExactDecimal(actual.unitPrice) >= 0, code);
            if (compareTerms) {
                Need(ExactDecimal(actual.unitPrice) == ExactDecimal(line.unitPrice) &&
                     actual.discount == (line.discount ?? "") && actual.taxCode == (line.taxCode ?? ""), code);
            }
            result[i] = actual;
        }
        return result;
    }
    static void CheckOrder(Invoice iv, Request r, string code) {
        Need(iv != null && !iv.Cancelled && iv.DebtorCode == r.debtorCode &&
             iv.CurrencyCode == r.currency && iv.DocDate.HasValue &&
             iv.DocDate.Value.ToString("yyyy-MM-dd", Invariant) == r.documentDate, code);
        ReadLines(iv.DataTableDetail, r.lines, true, code);
    }
    static object PrepareOrSave(DBSetting db, UserSession user, Request r) {
        bool save = r.operation == "createInvoice";
        if (save) ValidateOrder(r); else ValidateBasket(r);
        Require(user, "AR_DEBTOR_MAINTENANCE_OPEN", "INV_SALES_IV_NEW", "INV_SALES_IV_VIEW");
        var debtor = Match(new Reader(db), r.phone);
        if (save) Need(debtor == r.debtorCode, "DEBTOR_MISMATCH");
        var command = InvoiceCommand.Create(user, db);
        var iv = command.AddNew();
        iv.ShowCreditControlForm = false;
        iv.ShowOverdueControlForm = false;
        iv.TriggerQtySerialNumEntryForm = false;
        iv.TriggerFOCQtySerialNumEntryForm = false;
        iv.DisableShowSerialNumberEntryForm();
        iv.DisableShowEditTransferDetailForm();
        iv.DebtorCode = debtor;
        // Keep the SDK's document date, currency and pricing rules on both passes.
        foreach (var line in r.lines) {
            var d = iv.AddDetail();
            d.ItemCode = line.itemCode;
            d.UOM = line.unit;
            d.Location = line.location;
            d.Qty = ExactDecimal(line.quantity);
        }
        iv.SubmitEInvoice = false;
        iv.SubmitInvoiceNow = false;
        iv.SGEInvoiceSendToPeppol = false;
        iv.CalcNetTotal();
        if (!save) {
            Need(!iv.Cancelled && iv.DebtorCode == debtor && iv.DocDate.HasValue && Present(iv.CurrencyCode),
                 "INCOMPLETE_PREVIEW");
            return new { debtorCode = debtor, currency = iv.CurrencyCode,
                documentDate = iv.DocDate.Value.ToString("yyyy-MM-dd", Invariant),
                lines = ReadLines(iv.DataTableDetail, r.lines, false, "INCOMPLETE_PREVIEW") };
        }
        CheckOrder(iv, r, "ORDER_CHANGED");
        failure = "SAVE_OUTCOME_UNKNOWN";
        iv.Save();
        Need(iv.DocKey > 0 && Present(iv.DocNo), "SAVE_OUTCOME_UNKNOWN");
        var saved = command.View(iv.DocKey);
        CheckOrder(saved, r, "SAVED_INVOICE_REVIEW_REQUIRED");
        Need(saved.DocKey == iv.DocKey && saved.DocNo == iv.DocNo, "SAVED_REFERENCE_MISMATCH");
        return new { docKey = saved.DocKey.ToString(Invariant), docNo = saved.DocNo,
            currency = saved.CurrencyCode, netAmount = Amount(saved.NetTotal),
            taxAmount = Amount(saved.Tax), totalAmount = Amount(saved.FinalTotal) };
    }
    static object ExportPdf(DBSetting db, UserSession user, Request r) {
        Require(user, "INV_SALES_IV_VIEW", "INV_SALES_IV_DOC_REPORT_EXPORT");
        long key;
        Need(Int64.TryParse(r.docKey, NumberStyles.None, Invariant, out key) && key > 0 &&
             Present(r.docNo) && Present(r.debtorCode), "INVOICE_REFERENCE_REQUIRED");
        var saved = InvoiceCommand.Create(user, db).View(key);
        Need(saved != null && !saved.Cancelled && saved.DocKey == key && saved.DocNo == r.docNo &&
             saved.DebtorCode == r.debtorCode, "INVOICE_REFERENCE_MISMATCH");
        const string type = "Invoice Document";
        AutoCountReport.DefaultSystemReportFilename = Path.Combine(Sdk,"report.dat");
        AutoCountReport.RegisterReportType(type, typeof(InvoiceReportTypeHandler));
        var name = ReportDBUtil.Create(db).GetDefaultReport(type);
        Need(Present(name), "NO_DEFAULT_INVOICE_REPORT");
        var report = InvoiceListingReport.Create(user);
        var info = new ReportInfo("Invoice " + saved.DocNo, "INV_SALES_IV_DOC_REPORT_PRINT",
            "INV_SALES_IV_DOC_REPORT_EXPORT", "") { DocType = "IV", DocKey = key };
        var file = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N") + ".pdf");
        try {
            ReportTool.ExportReportByName(name, report.GetReportDataSource(key), user,
                report.GetBasicReportOption(), info, file, ExportFormat.Pdf);
            var bytes = File.ReadAllBytes(file);
            Need(bytes.Length > 5 && Encoding.ASCII.GetString(bytes,0,5) == "%PDF-", "PDF_INVALID");
            return new { pdf = Convert.ToBase64String(bytes) };
        } finally { if (File.Exists(file)) File.Delete(file); }
    }

    static object Read(Request r) {
        failure = "TEST_BOOK_READ_FAILED";
        var cfg = new SqlConnectionStringBuilder {
            DataSource = Server, InitialCatalog = Database, IntegratedSecurity = true,
            ApplicationIntent = ApplicationIntent.ReadOnly
        };
        using (var conn = new SqlConnection(cfg.ConnectionString)) {
            conn.Open();
            var db = new Reader(conn);
            CheckBook(db, false);
            return Query(r, db);
        }
    }
    static object Query(Request r, Reader db) {
        switch (r.operation) {
        case "listCategories":
            return Categories(db);
        case "readCatalogue":
            return Catalogue(db, r);
        case "getProducts":
        case "lookupStock":
            bool stockOnly = r.operation == "lookupStock";
            return Products(db, stockOnly ? new ProductKey[] { r } : r.keys, stockOnly);
        case "matchDebtor":
            return Match(db, r.phone);
        default: throw new Rejected("UNKNOWN_OPERATION");
        }
    }
    static object Run(Request request) {
        if (request.operation != "createInvoice" && request.operation != "prepareOrder" && request.operation != "exportPdf") {
            Need(Environment.GetEnvironmentVariable("WA_AC_TEST_READS") == "1", "TEST_READS_DISABLED");
            return Read(request);
        }
        Need(Environment.GetEnvironmentVariable("WA_AC_ENABLED") == "1", "AUTOCOUNT_DISABLED");
        if (request.operation == "prepareOrder") ValidateBasket(request);
        if (request.operation == "createInvoice") {
            ValidateOrder(request);
            Need(Environment.GetEnvironmentVariable("WA_AC_ALLOW_INVOICE") == "1", "INVOICE_DISABLED");
        }
        failure = "AUTOCOUNT_SESSION_FAILED";
        var login = ReadLogin(request);
        using (var db = new DBSetting(DBServerType.SQL2000, Server, Database)) {
            CheckBook(new Reader(db), true);
            var user = new UserSession(db);
            try {
                try {
                    Need(user.Login(login.user, login.password) && user.IsLogin, "LOGIN_FAILED");
                } finally { login.user = null; login.password = null; }
                user.SetAsCurrent();
                failure = "SDK_OPERATION_FAILED";
                return request.operation == "exportPdf" ? ExportPdf(db, user, request)
                                                        : PrepareOrSave(db, user, request);
            } finally { if (user.IsLogin) user.Logout(); }
        }
    }
    static void SelfTest() {
        // In-memory input only. No DBSetting, login, SDK operations or saved records.
        var rows = new DataTable();
        foreach (var column in new[] { "AccNo","IsActive","Mobile","Phone1","Phone2" }) rows.Columns.Add(column);
        rows.Rows.Add("DEMO", "T", "012-000 0001", "03-0000 0002", "+60 12 000 0003");
        foreach (var phone in new[] { "60120000001", "+60300000002", "0120000003" })
            Need(ResolveDebtor(rows,phone) == "DEMO", "PHONE_TEST_FAILED");
        rows.Rows.Add("OTHER", "T", "0120000001", "", "");
        try { ResolveDebtor(rows,"60120000001"); throw new Exception(); }
        catch (Rejected e) { Need(e.Message == "AMBIGUOUS_DEBTOR", "PHONE_TEST_FAILED"); }
        try { ValidateOrder(new Request()); throw new Exception(); }
        catch (Rejected e) { Need(e.Message == "CONFIRMATION_REQUIRED", "CONFIRMATION_TEST_FAILED"); }
        Need(ExactDecimal("000.01000") == 0.01m && Amount(DBNull.Value) == null, "AMOUNT_TEST_FAILED");
        try { ExactDecimal("0.00000000000000000000000000001"); throw new Exception(); }
        catch (Rejected e) { Need(e.Message == "DECIMAL_PRECISION_LOSS", "AMOUNT_TEST_FAILED"); }
        var details = new DataTable();
        foreach (var column in new[] { "Seq","ItemCode","UOM","Location","Qty","UnitPrice","Discount","TaxCode" })
            details.Columns.Add(column);
        details.Rows.Add("1","DEMO","UNIT","TEST","1.00","15.50","5%","TX");
        var basket = new[] { new OrderLine { itemCode="DEMO",unit="UNIT",location="TEST",quantity="1" } };
        var preview = ReadLines(details, basket, false, "PREVIEW_FAILED");
        Need(preview[0].unitPrice == "15.50" && preview[0].discount == "5%" && preview[0].taxCode == "TX",
             "PREVIEW_FAILED");
        ReadLines(details, preview, true, "TERMS_TEST_FAILED");
        foreach (var column in new[] { "UnitPrice","Discount","TaxCode","Qty","Location","UOM","ItemCode" }) {
            var changed = details.Copy();
            changed.Rows[0][column] = "2";
            try { ReadLines(changed, preview, true, "ORDER_CHANGED"); throw new Exception(); }
            catch (Rejected e) { Need(e.Message == "ORDER_CHANGED", "TERMS_TEST_FAILED"); }
        }
        Console.WriteLine("PASS offline debtor, confirmation, decimal, preview and changed-line checks");
    }
    [STAThread] public static int Main(string[] args) {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        AppDomain.CurrentDomain.AssemblyResolve += (sender, e) => {
            var file = Path.Combine(Sdk, new AssemblyName(e.Name).Name + ".dll");
            return File.Exists(file) ? Assembly.LoadFrom(file) : null;
        };
        try {
            if (args.Length == 1 && args[0] == "--self-test") { SelfTest(); return 0; }
            Need(args.Length == 0, "INVALID_REQUEST");
            var request = Json.Deserialize<Request>(Console.In.ReadToEnd());
            Need(request != null && Present(request.operation), "INVALID_REQUEST");
            Console.WriteLine(Json.Serialize(new { ok = true, result = Run(request) }));
            return 0;
        } catch (Exception e) {
            Console.WriteLine(Json.Serialize(new { ok = false, error = e is Rejected ? e.Message : failure }));
            return 1;
        }
    }
}
